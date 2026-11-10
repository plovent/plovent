/**
 * A rollout widened from a flag's or an experiment's page, against a stand-in
 * of the rollout route: the ladder's next rung offered, a dry run first
 * (whom it would reach, every blocker the agent policy names), then made;
 * a change request (202) said as one, and a refusal in the API's words.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, expect, test, vi } from "vitest";

import { ApiError, type Changed, type FlagWritten } from "../../lib/api.ts";
import { RolloutControl } from "./rollout.tsx";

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

function render(
	send: (share: number, reason: string | undefined, dry: boolean) => Promise<Changed<FlagWritten>>,
) {
	const host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	const client = new QueryClient();
	const changed = vi.fn(async () => undefined);
	act(() =>
		root?.render(
			<QueryClientProvider client={client}>
				<RolloutControl
					current={1}
					ladder={[1, 5, 10, 25, 50, 100]}
					ceiling={50}
					send={send}
					onChanged={changed}
				/>
			</QueryClientProvider>,
		),
	);
	return { host, changed };
}

const button = (host: HTMLElement, text: string) => {
	const found = [...host.querySelectorAll("button")].find((one) =>
		one.textContent?.trim().startsWith(text),
	);
	if (!found) throw new Error(`no button "${text}" in: ${host.textContent}`);
	return found;
};

async function click(element: HTMLElement) {
	await act(async () => element.click());
	await settle();
}

const written = (dry: boolean): FlagWritten => ({
	changed: !dry,
	...(dry ? { dry_run: true } : {}),
	flag: {} as FlagWritten["flag"],
	exposure: "increase",
	changes: [{ field: "rules.0.rollout_percentage", before: 1, after: 5 }],
	activity_id: dry ? null : 41,
	reach: { available: true, before: 12, after: 60, total: 1200, neutral: [], method: "persons" },
	blockers: [],
});

test("offers the next rung, shows what widening would do, then widens", async () => {
	const sent: Array<[number, string | undefined, boolean]> = [];
	const { host, changed } = render(async (share, reason, dry) => {
		sent.push([share, reason, dry]);
		return written(dry);
	});
	expect(host.textContent).toContain("5% · next rung");
	expect(host.textContent).toContain("Past 50% the project asks someone with full access.");
	await click(button(host, "See what it would do"));
	expect(sent).toEqual([[5, undefined, true]]);
	expect(host.textContent).toContain("It would reach more people.");
	expect(host.textContent).toContain("Reaches 12 of 1,200 people now");
	expect(changed).not.toHaveBeenCalled();
	await click(button(host, "Widen to 5%"));
	expect(sent.at(-1)).toEqual([5, undefined, false]);
	expect(changed).toHaveBeenCalled();
	expect(host.textContent).toContain("flag evaluation sees it within 30 seconds");
});

test("says a change held for approval, and a refusal with every blocker, as the API says them", async () => {
	let answer: "held" | "refused" = "held";
	const { host } = render(async () => {
		if (answer === "held") {
			return {
				approval_required: true,
				detail: "held",
				request: { id: 3, approve_url: "https://example.test/approve?request=3" },
			};
		}
		throw new ApiError(403, {
			type: "permission_denied",
			code: "agent_ceiling",
			detail: "Past the project's ceiling of 50%.",
			blockers: [
				{
					code: "agent_ceiling",
					status: 403,
					detail: "Past the project's ceiling of 50%.",
					approvable: true,
				},
				{
					code: "agent_dwell",
					status: 429,
					detail: "Widened 10 minutes ago: 20 more to wait.",
					approvable: false,
					retry_at: "2026-11-10T12:00:00Z",
				},
			],
		});
	});
	await click(button(host, "100%"));
	await click(button(host, "Widen to 100%"));
	expect(host.textContent).toContain("Waiting for approval");
	expect(host.querySelector('a[href="https://example.test/approve?request=3"]')).not.toBeNull();
	answer = "refused";
	await click(button(host, "Widen to 100%"));
	expect(host.textContent).toContain("Not changed");
	expect(host.textContent).toContain("Past the project's ceiling of 50%.");
	expect(host.textContent).toContain("Widened 10 minutes ago: 20 more to wait.");
	expect(host.textContent).toContain("A person with full access can approve it.");
});
