/**
 * Has Cloudflare email the account when the deployment is unhealthy, as
 * notification policies (API.md §4.8):
 * - **Workers Issues**: each new issue in the account's Workers, which is
 *   every uncaught exception, failed invocation, 5xx and logged error, the
 *   hourly health check's errors among them, emailed as it is raised. The
 *   alert type is the one Workers Issues' own automations make,
 *   `workers_observability_real_time_issue`, found among the account's
 *   available alerts, since Cloudflare's API reference does not list it yet.
 * - **Usage-based billing**, where the account offers it (Professional plans
 *   and up, pay as you go): an email when a product's usage passes a limit,
 *   one policy for each `--usage <product>=<limit>`. Which products there are
 *   is the account's to say, so the script prints them.
 *
 * Budget alerts, on the account's whole spend, have no API: the dashboard,
 * Manage Account > Billing > Billable Usage > Create budget alert. The script
 * says so.
 *
 * Run again, it changes only what differs, finding its policies by name.
 *
 *   node --experimental-strip-types scripts/notifications.ts --token-file <file> \
 *     [--email you@example.com] [--usage <product>=<limit> ...] [--issues-filters '<json>'] [--dry-run]
 *
 * with CLOUDFLARE_ACCOUNT_ID in the environment or in .env, and a Cloudflare
 * API token in the file holding, on that account, Notifications Write (or
 * Account Settings Write); and User Details Read where `--email` is not given,
 * to email the token's own user. `--issues-filters` narrows the Issues policy
 * by the filters its alert type takes, which the script prints: every Worker
 * on the account otherwise. `--dry-run` reads everything and says what it
 * would change. It never prints the token.
 */

import { readFileSync } from "node:fs";
import { accountId } from "./r2-sql-direct.ts";

/** The alert type Workers Issues' automations deliver as (observed 2026-10-09). */
export const ISSUES_ALERT = "workers_observability_real_time_issue";
export const USAGE_ALERT = "billing_usage_alert";

/** The policies this script keeps, by name: anything else on the account is left alone. */
export const ISSUES_POLICY = "plovent: Workers Issues";
export const usagePolicyName = (product: string) => `plovent: usage of ${product}`;

export interface Policy {
	id?: string;
	name: string;
	description?: string;
	enabled: boolean;
	alert_type: string;
	mechanisms: { email?: Array<{ id: string }> };
	filters?: Record<string, string[]>;
}

interface AvailableAlert {
	type?: string;
	display_name?: string;
	description?: string;
	filter_options?: unknown;
}

/** Cloudflare's API, as far as the script asks it. */
export interface Api {
	get<T>(path: string): Promise<T>;
	post<T>(path: string, body: unknown): Promise<T>;
	put<T>(path: string, body: unknown): Promise<T>;
}

/** The account's API, as `token`: each answer's `result`, or a thrown error naming Cloudflare's. */
export function api(account: string, token: string, fetcher: typeof fetch = fetch): Api {
	const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
		const base = path.startsWith("/user") ? "" : `/accounts/${account}`;
		const response = await fetcher(`https://api.cloudflare.com/client/v4${base}${path}`, {
			method,
			headers: {
				authorization: `Bearer ${token}`,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		const answer = (await response.json().catch(() => ({}))) as {
			success?: boolean;
			result?: T;
			errors?: Array<{ code?: number; message?: string }>;
		};
		if (!response.ok || answer.success === false) {
			const errors = (answer.errors ?? []).map((e) => `${e.code ?? ""} ${e.message ?? ""}`.trim());
			throw new Error(`${method} ${path}: ${response.status} ${errors.join("; ")}`.trim());
		}
		return answer.result as T;
	};
	return {
		get: (path) => call("GET", path),
		post: (path, body) => call("POST", path, body),
		put: (path, body) => call("PUT", path, body),
	};
}

/** Every alert the account may have a policy for, whichever way Cloudflare groups them. */
export function alertsOf(available: unknown): AvailableAlert[] {
	if (Array.isArray(available)) return available as AvailableAlert[];
	if (available && typeof available === "object")
		return Object.values(available).flatMap((group) => (Array.isArray(group) ? group : []));
	return [];
}

export interface Plan {
	email: string;
	/** `<product>=<limit>`, each a usage-based billing policy. */
	usage: string[];
	issuesFilters?: Record<string, string[]>;
	dryRun: boolean;
}

/** The policies the account should have: the Issues one, and one for each usage limit. */
export function wanted(plan: Plan, issuesAlert: string): Policy[] {
	const email = { email: [{ id: plan.email }] };
	return [
		{
			name: ISSUES_POLICY,
			description:
				"Each new issue in this account's Workers: an uncaught exception, a failed invocation, a 5xx or a logged error, the Plovent health check's among them (API.md §4.8).",
			enabled: true,
			alert_type: issuesAlert,
			mechanisms: email,
			...(plan.issuesFilters ? { filters: plan.issuesFilters } : {}),
		},
		...plan.usage.map((pair) => {
			const [product, limit] = pair.split("=");
			if (!product || !limit) throw new Error(`--usage takes <product>=<limit>, not ${pair}`);
			return {
				name: usagePolicyName(product),
				description: `An email once ${product} passes ${limit} this billing period.`,
				enabled: true,
				alert_type: USAGE_ALERT,
				mechanisms: email,
				filters: { product: [product], limit: [limit] },
			};
		}),
	];
}

/** Whether a policy kept on the account already says what `want` says. */
function same(kept: Policy, want: Policy): boolean {
	const fields = (policy: Policy) =>
		JSON.stringify([
			policy.enabled,
			policy.alert_type,
			policy.mechanisms.email?.map((each) => each.id).sort((a, b) => a.localeCompare(b)) ?? [],
			Object.entries(policy.filters ?? {}).sort(([a], [b]) => a.localeCompare(b)),
		]);
	return fields(kept) === fields(want);
}

/** Makes or changes each policy that differs; 0, or 1 where something could not be. */
export async function setUp(plan: Plan, cf: Api, log: (line: string) => void): Promise<number> {
	const alerts = alertsOf(await cf.get<unknown>("/alerting/v3/available_alerts"));
	const issues = alerts.find((alert) => alert.type === ISSUES_ALERT);
	if (!issues) {
		log(
			`This account offers no ${ISSUES_ALERT} alert: Workers Issues may not be on for it yet. Its alerts: ${alerts
				.map((alert) => alert.type)
				.filter(Boolean)
				.join(", ")}`,
		);
		return 1;
	}
	log(`Workers Issues' alert filters: ${JSON.stringify(issues.filter_options ?? null)}`);
	const usage = alerts.find((alert) => alert.type === USAGE_ALERT);
	if (plan.usage.length > 0 && !usage) {
		log(
			`This account offers no ${USAGE_ALERT} alert: usage-based billing alerts need a Professional plan or above, paid as you go.`,
		);
		return 1;
	}
	if (usage)
		log(
			`Usage-based billing's filters, its products among them: ${JSON.stringify(usage.filter_options ?? null)}`,
		);

	const kept = await cf.get<Policy[]>("/alerting/v3/policies");
	for (const want of wanted(plan, issues.type as string)) {
		const found = (kept ?? []).find((policy) => policy.name === want.name);
		if (found && same(found, want)) {
			log(`unchanged: ${want.name}`);
			continue;
		}
		log(`${found ? "change" : "make"}: ${want.name}, to ${plan.email}`);
		if (plan.dryRun) continue;
		if (found) await cf.put(`/alerting/v3/policies/${found.id}`, want);
		else await cf.post("/alerting/v3/policies", want);
	}
	log(
		"Budget alerts, on the account's whole spend, have no API: Manage Account > Billing > Billable Usage > Create budget alert, in the dashboard.",
	);
	return 0;
}

function option(name: string): string[] {
	return process.argv.flatMap((arg, at) =>
		arg === `--${name}` && process.argv[at + 1] ? [process.argv[at + 1] as string] : [],
	);
}

async function main(): Promise<void> {
	const usage =
		"node --experimental-strip-types scripts/notifications.ts --token-file <file> [--email <address>] [--usage <product>=<limit> ...] [--issues-filters '<json>'] [--dry-run]";
	const [tokenFile] = option("token-file");
	if (!tokenFile) {
		console.error(`usage: ${usage}`);
		process.exit(2);
	}
	const cf = api(accountId(), readFileSync(tokenFile, "utf8").trim());
	const [given] = option("email");
	const email =
		given ??
		(await cf
			.get<{ email?: string }>("/user")
			.then((user) => user.email)
			.catch(() => undefined));
	if (!email) {
		console.error(
			"Name the address to email with --email: the token could not read its own user's.",
		);
		process.exit(2);
	}
	const [filters] = option("issues-filters");
	process.exit(
		await setUp(
			{
				email,
				usage: option("usage"),
				...(filters ? { issuesFilters: JSON.parse(filters) as Record<string, string[]> } : {}),
				dryRun: process.argv.includes("--dry-run"),
			},
			cf,
			(line) => console.log(line),
		),
	);
}

if (import.meta.main) await main();
