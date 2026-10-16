/**
 * The notification policies against an account held in memory: Cloudflare's
 * Notifications API as far as the script asks it — the available alerts, as
 * grouped by category, the policies, and the token's user — and what the
 * script makes, changes and leaves.
 */

import { describe, expect, it } from "vitest";
import {
	alertsOf,
	api,
	type Api,
	ISSUES_ALERT,
	ISSUES_POLICY,
	type Plan,
	type Policy,
	setUp,
	USAGE_ALERT,
	usagePolicyName,
} from "./notifications.ts";

/** An account's notifications: its available alerts and its policies. */
function account(alerts: string[] = [ISSUES_ALERT, USAGE_ALERT, "dos_attack_l7"]) {
	const policies: Policy[] = [
		{
			id: "p-0",
			name: "someone else's",
			enabled: true,
			alert_type: "dos_attack_l7",
			mechanisms: {},
		},
	];
	const writes: Array<[string, string, unknown]> = [];
	const cf: Api = {
		get: async <T>(path: string) => {
			if (path === "/alerting/v3/available_alerts") {
				return {
					Developer: alerts
						.filter((type) => type !== "dos_attack_l7")
						.map((type) => ({
							type,
							display_name: type,
							filter_options:
								type === USAGE_ALERT ? [{ key: "product", ComparisonOperator: "==" }] : [],
						})),
					Security: alerts.includes("dos_attack_l7") ? [{ type: "dos_attack_l7" }] : [],
				} as T;
			}
			if (path === "/alerting/v3/policies") return structuredClone(policies) as T;
			throw new Error(`no ${path}`);
		},
		post: async <T>(path: string, body: unknown) => {
			writes.push(["POST", path, body]);
			policies.push({ ...(body as Policy), id: `p-${policies.length}` });
			return {} as T;
		},
		put: async <T>(path: string, body: unknown) => {
			writes.push(["PUT", path, body]);
			const id = path.split("/").at(-1);
			const at = policies.findIndex((policy) => policy.id === id);
			policies[at] = { ...(body as Policy), id: id as string };
			return {} as T;
		},
	};
	return { cf, policies, writes };
}

const PLAN: Plan = { email: "ops@example.com", usage: [], dryRun: false };
const quiet = () => {};

describe("the notification policies", () => {
	it("email each new Workers Issue to the account, by the alert type Issues' automations deliver as", async () => {
		const { cf, writes, policies } = account();
		expect(await setUp(PLAN, cf, quiet)).toBe(0);
		expect(writes).toHaveLength(1);
		expect(writes[0]?.slice(0, 2)).toEqual(["POST", "/alerting/v3/policies"]);
		expect(policies.find((p) => p.name === ISSUES_POLICY)).toMatchObject({
			alert_type: ISSUES_ALERT,
			enabled: true,
			mechanisms: { email: [{ id: "ops@example.com" }] },
		});
		// Nobody else's policy is touched.
		expect(policies.find((p) => p.id === "p-0")?.name).toBe("someone else's");
	});

	it("add a usage-based billing policy for each limit named", async () => {
		const { cf, policies } = account();
		expect(await setUp({ ...PLAN, usage: ["workers_standard_requests=50000000"] }, cf, quiet)).toBe(
			0,
		);
		expect(
			policies.find((p) => p.name === usagePolicyName("workers_standard_requests")),
		).toMatchObject({
			alert_type: USAGE_ALERT,
			filters: { product: ["workers_standard_requests"], limit: ["50000000"] },
			mechanisms: { email: [{ id: "ops@example.com" }] },
		});
	});

	it("change only what differs when run again: nothing, then the address", async () => {
		const { cf, writes } = account();
		await setUp(PLAN, cf, quiet);
		await setUp(PLAN, cf, quiet);
		expect(writes).toHaveLength(1);
		await setUp({ ...PLAN, email: "oncall@example.com" }, cf, quiet);
		const [method, path, body] = writes.at(-1) ?? [];
		expect([method, path]).toEqual(["PUT", "/alerting/v3/policies/p-1"]);
		expect((body as Policy).mechanisms).toEqual({ email: [{ id: "oncall@example.com" }] });
	});

	it("write nothing on a dry run, and say what it would", async () => {
		const { cf, writes } = account();
		const lines: string[] = [];
		expect(await setUp({ ...PLAN, dryRun: true }, cf, (line) => void lines.push(line))).toBe(0);
		expect(writes).toEqual([]);
		expect(lines).toContain(`make: ${ISSUES_POLICY}, to ops@example.com`);
		expect(lines.at(-1)).toContain("Budget alerts");
	});

	it("say so where the account offers no Issues alert, or no usage-based billing, and make nothing", async () => {
		const noIssues = account(["dos_attack_l7"]);
		const lines: string[] = [];
		expect(await setUp(PLAN, noIssues.cf, (line) => void lines.push(line))).toBe(1);
		expect(lines[0]).toContain(`no ${ISSUES_ALERT}`);
		const noUsage = account([ISSUES_ALERT]);
		expect(await setUp({ ...PLAN, usage: ["x=1"] }, noUsage.cf, quiet)).toBe(1);
		expect(noUsage.writes).toEqual([]);
	});

	it("read alerts grouped by category, or listed", () => {
		expect(alertsOf({ A: [{ type: "a" }], B: [{ type: "b" }] }).map((a) => a.type)).toEqual([
			"a",
			"b",
		]);
		expect(alertsOf([{ type: "c" }]).map((a) => a.type)).toEqual(["c"]);
		expect(alertsOf(null)).toEqual([]);
	});
});

describe("Cloudflare's API, as the script asks it", () => {
	it("asks the account's paths, and the user's own, with the token, and names Cloudflare's errors", async () => {
		const asked: string[] = [];
		const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
			asked.push(
				`${init?.method} ${String(input)} ${new Headers(init?.headers).get("authorization")}`,
			);
			if (String(input).endsWith("/policies"))
				return Response.json(
					{ success: false, errors: [{ code: 10000, message: "Authentication error" }] },
					{ status: 403 },
				);
			return Response.json({ success: true, result: { email: "me@example.com" } });
		}) as typeof fetch;
		const cf = api("acct", "secret-token", fetcher);
		expect(await cf.get<{ email: string }>("/user")).toEqual({ email: "me@example.com" });
		let refused = "";
		try {
			await cf.get("/alerting/v3/policies");
		} catch (error) {
			refused = String(error);
		}
		expect(refused).toContain("403 10000 Authentication error");
		expect(asked).toEqual([
			"GET https://api.cloudflare.com/client/v4/user Bearer secret-token",
			"GET https://api.cloudflare.com/client/v4/accounts/acct/alerting/v3/policies Bearer secret-token",
		]);
	});
});
