/**
 * An experiment's guardrails on its page (API.md §5.45): its whole run
 * watched, every test variant against its control, what guards it said
 * plainly; a variant its guardrails cut shown with when and why, restored
 * by a person's click, and a limited person's restore said as the change
 * request it is.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, expect, test } from "vitest";

import type { Guardrails, GuardrailsSet } from "../../lib/api.ts";
import { GuardrailsPanel } from "./guardrails.tsx";

let root: ReturnType<typeof createRoot> | undefined;

beforeAll(() => {
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
	act(() => root?.unmount());
	document.body.replaceChildren();
});

async function settle() {
	for (let i = 0; i < 5; i++) await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

const breach = {
	name: "Exceptions per exposed one",
	kind: "exceptions",
	id: null,
	verdict: "breach",
	detail: "Exceptions per exposed one went up by 0.05 per exposed one for b against control.",
	arms: ["b"],
	variant: "b",
};

const answer = {
	scope: "Experiment",
	item_id: "7",
	item_key: "Pricing",
	config: {
		enabled: null,
		metrics: null,
		exceptions: null,
		alerts: [],
		primary: null,
		primary_margin: null,
		ab_action: null,
	},
	effective: {
		watches: { limited: true, full_access: true },
		metrics: [],
		exceptions: true,
		exceptions_captured: true,
		alerts: [],
		whole_run: true,
		primary: { uuid: "m1", name: "Purchases", goal: "increase", margin: 0.1 },
		page_speed: false,
		srm: true,
		ab_action: "pause",
		alpha_each: 0.0125,
		cut: ["b"],
	},
	warnings: [],
	checks_run: true,
	watch: {
		status: "watching",
		whole_run: true,
		phase: "run",
		last_check: {
			check: 2,
			at: "2026-11-14T11:45:00.000Z",
			verdict: "clear",
			guardrails: [{ ...breach, acknowledged: true }],
		},
		rollback: {
			action: "cut",
			at: "2026-11-14T11:30:00.000Z",
			breach,
			variants: ["b"],
			entry: 12,
			annotation: null,
		},
		cuts: [
			{
				variant: "b",
				at: "2026-11-14T11:30:00.000Z",
				entry: 12,
				breaches: [breach],
				restored_at: null,
			},
		],
		next_check_at: "2026-11-14T12:00:00.000Z",
		reason: null,
	},
} as unknown as Guardrails;

test("says its whole run is watched, shows a cut variant with why, and restores it as a person asks", async () => {
	const host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	const sent: GuardrailsSet[] = [];
	const client = new QueryClient();
	act(() =>
		root?.render(
			<QueryClientProvider client={client}>
				<GuardrailsPanel
					query={{ queryKey: ["guardrails", 7], queryFn: async () => answer }}
					scope="experiment:write"
					set={async (change) => {
						sent.push(change);
						// A limited person's restore: asked of another, as the API answers it.
						return {
							approval_required: true,
							request: { id: 3, refused: { code: "agent_guardrail_breached" } },
							detail: "Asked of a person.",
						};
					}}
					onChanged={async () => undefined}
				/>
			</QueryClientProvider>,
		),
	);
	await settle();
	const text = host.textContent ?? "";
	expect(text).toContain("Its whole run: every test variant against its control");
	expect(text).toContain("Purchases: cut once surely 10% worse");
	expect(text).toContain("A mismatch pauses it");
	expect(text).toContain("Cut b");
	expect(text).toContain("its share is shown the control");
	expect(text).toContain("overridden by a person");
	const restore = [...host.querySelectorAll("button")].find((one) =>
		one.textContent?.includes("Restore b"),
	);
	if (!restore) throw new Error(`no restore in: ${text}`);
	await act(async () => restore.click());
	await settle();
	expect(sent).toEqual([{ restore: ["b"] }]);
});
