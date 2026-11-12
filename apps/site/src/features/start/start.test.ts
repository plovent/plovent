import { describe, expect, it } from "vitest";

import {
	FAKE_FAILING_NAME,
	fakeCloudflare,
	INSTALL_SCOPES,
	mayInstall,
	mayMakeTokens,
	NeedsWorkersPaid,
	SIGN_IN_SCOPES,
	TOKEN_SCOPES,
	TRAFFIC_SCOPES,
} from "./cloudflare.ts";
import { cloudflareApi } from "./cloudflare-api.ts";
import {
	DEPLOYMENT_TAG,
	failure,
	finished,
	partsOf,
	stepsOf,
	tablePartsOf,
	waitingOnYou,
} from "./install.ts";
import { type Account, branchOf, locationNear, nameProblem, statusOf } from "./journey.ts";
import { challengeOf, seal, unseal } from "./seal.ts";

const account = (over: Partial<Account> = {}): Account => ({
	id: "a",
	name: "A",
	plan: "paid",
	canDeploy: true,
	deployments: [],
	...over,
});
const deployment = (name: string) => ({ name, url: `https://${name}.a.workers.dev` });

describe("where an account leads", () => {
	it("opens a deployment that's there, whatever the plan or role", () => {
		for (const over of [{}, { plan: "free" as const }, { canDeploy: false }])
			expect(branchOf(account({ ...over, deployments: [deployment("p")] }))).toEqual({
				kind: "open",
				deployment: deployment("p"),
			});
	});

	it("asks which, of several", () => {
		expect(branchOf(account({ deployments: [deployment("p"), deployment("q")] })).kind).toBe(
			"choose",
		);
	});

	it("with none: an admin before an upgrade, an upgrade before installing", () => {
		expect(branchOf(account({ canDeploy: false, plan: "free" })).kind).toBe("ask-admin");
		expect(branchOf(account({ plan: "free" })).kind).toBe("upgrade");
		expect(branchOf(account()).kind).toBe("install");
		// A plan Cloudflare won't tell goes to the installer, which finds out.
		expect(branchOf(account({ plan: "unknown" })).kind).toBe("install");
	});

	it("says each on the account list", () => {
		expect(statusOf(account())).toBe("Ready to install");
		expect(statusOf(account({ plan: "free" }))).toBe("Needs Workers Paid");
		expect(statusOf(account({ deployments: [deployment("p"), deployment("q")] }))).toBe(
			"2 deployments",
		);
	});

	it("takes a name a Worker can have, and not one already there", () => {
		expect(nameProblem("plovent", account())).toBeNull();
		for (const bad of ["pl", "Plovent", "1plovent", "plovent-", "plo vent", "a".repeat(31)])
			expect(nameProblem(bad, account()), bad).not.toBeNull();
		expect(nameProblem("p1", account())).not.toBeNull();
		expect(nameProblem("taken", account({ deployments: [deployment("taken")] }))).toMatch(
			/already/u,
		);
	});
});

describe("what each consent asks of Cloudflare", () => {
	it("signing in reads only, and installing asks for the writes besides", () => {
		const writes = /\.(write|edit|admin)$/u;
		expect(SIGN_IN_SCOPES.filter((scope) => writes.test(scope))).toEqual([]);
		// Reading the sites' traffic, for what installing would cost, writes nothing either.
		expect(TRAFFIC_SCOPES.filter((scope) => writes.test(scope))).toEqual([]);
		expect(INSTALL_SCOPES.filter((scope) => !writes.test(scope))).toEqual([]);
		// Workers Editor can't create a Worker.
		expect(INSTALL_SCOPES).toContain("workers-scripts.admin");
		// Making tokens is its own list: Cloudflare lists it as sensitive, switched off.
		expect(INSTALL_SCOPES).not.toContain("account-api-tokens.write");
		// With the reads the tokens it makes carry: Cloudflare caps a made token at what was granted.
		expect(TOKEN_SCOPES).toEqual([
			"account-api-tokens.write",
			"r2-catalog-sql.read",
			"account-analytics.read",
			"analytics.read",
		]);
		expect(mayMakeTokens([...SIGN_IN_SCOPES, ...INSTALL_SCOPES])).toBe(false);
		expect(mayMakeTokens([...TOKEN_SCOPES])).toBe(true);
	});

	it("lets a grant install only with every install scope in it", () => {
		expect(mayInstall([...SIGN_IN_SCOPES])).toBe(false);
		expect(mayInstall([...SIGN_IN_SCOPES, ...INSTALL_SCOPES])).toBe(true);
		// Unticked on Cloudflare's screen: one is enough to stop it.
		expect(mayInstall([...SIGN_IN_SCOPES, ...INSTALL_SCOPES.slice(1)])).toBe(false);
	});

	it("in the stand-in, grants what was asked, so both consents can be walked", async () => {
		const cloudflare = fakeCloudflare(() => 0);
		const grantFor = async (scopes: readonly string[]) => {
			const url = new URL(
				cloudflare.authorizeUrl({
					state: "s",
					challenge: "c",
					redirectUri: "https://x/cb",
					scopes,
				}),
			);
			return cloudflare.exchange({
				code: url.searchParams.get("code") ?? "",
				verifier: "v",
				redirectUri: "https://x/cb",
			});
		};
		expect(mayInstall((await grantFor(SIGN_IN_SCOPES)).scopes)).toBe(false);
		expect(mayInstall((await grantFor([...SIGN_IN_SCOPES, ...INSTALL_SCOPES])).scopes)).toBe(true);
	});
});

describe("what an install makes", () => {
	it("names every piece after the deployment, streams with underscores as Pipelines takes them", () => {
		const parts = partsOf("acme-analytics");
		expect(parts).toEqual({
			worker: "acme-analytics",
			auth: "acme-analytics-auth",
			database: "acme-analytics-auth",
			streams: [
				"acme_analytics_events",
				"acme_analytics_person_overrides",
				"acme_analytics_persons",
				"acme_analytics_groups",
				"acme_analytics_person_event_daily",
				"acme_analytics_event_counts_15m",
				"acme_analytics_person_event_first",
				"acme_analytics_session_replay_events",
				"acme_analytics_console_logs",
				"acme_analytics_heatmaps",
			],
			datasets: "acme_analytics",
			bucket: "acme-analytics-events",
			ingestQueue: "acme-analytics-ingest",
			urgentQueue: "acme-analytics-ingest-urgent",
			ingestDeadLetters: "acme-analytics-ingest-dlq",
			queue: "acme-analytics-destinations",
			daily: "acme-analytics-daily",
			application: "acme-analytics-dailyjob",
			tablesToken: "acme-analytics-tables",
			analyticsToken: "acme-analytics-analytics",
			token: "acme-analytics-updates",
			capture: "acme-analytics-capture",
		});
		for (const name of Object.values(parts).flat())
			expect(name.replaceAll("_", "-")).toMatch(/^acme-analytics/u);
	});

	it("names a table's stream by its columns, so other columns are another stream", () => {
		const fields = [{ name: "id", type: "string", required: true }];
		const named = tablePartsOf("acme", { table: "events", fields });
		expect(named.stream).toMatch(/^acme_events_[0-9a-f]{6}$/u);
		expect(named.sink).toBe(`${named.stream}_sink`);
		expect(tablePartsOf("acme", { table: "events", fields: [...fields] })).toEqual(named);
		for (const other of [
			[...fields, { name: "plan", type: "string" }],
			[{ name: "id", type: "string" }],
			[{ name: "id", type: "int64", required: true }],
		])
			expect(tablePartsOf("acme", { table: "events", fields: other }).stream).not.toBe(
				named.stream,
			);
	});

	it("says those same names in the install's steps", () => {
		const said = stepsOf("acme")
			.map((step) => step.detail)
			.join(" ");
		// The container application is the daily job's, said as the daily job; the streams, named by
		// their columns too, are said as one for each table; capture's Worker isn't an install's.
		for (const [part, name] of Object.entries(partsOf("acme")))
			if (part !== "application" && part !== "streams" && part !== "capture")
				expect(said).toContain(name);
	});
});

describe("sealed cookies", () => {
	it("open under their secret before they lapse, and under nothing else", async () => {
		const sealed = await seal({ token: "t" }, "secret", 2000);
		expect(await unseal(sealed, "secret", 1000)).toEqual({ token: "t" });
		expect(await unseal(sealed, "other", 1000)).toBeNull();
		expect(await unseal(sealed, "secret", 2000)).toBeNull();
		expect(await unseal(`${sealed.slice(0, -2)}AA`, "secret", 1000)).toBeNull();
		expect(await unseal(undefined, "secret")).toBeNull();
		expect(await unseal("not a seal", "secret")).toBeNull();
	});

	// The challenge as Python's hashlib and base64 make it, unpadded base64url of the SHA-256.
	it("make PKCE's S256 challenge (RFC 7636 §4.2)", async () => {
		expect(await challengeOf("dBjftJeZ4CVP-mJ92K9pYfDX0WjHCVJcmtxv5ZXaFlYvaEf2yJA4fFoz54k")).toBe(
			"O-SjLrLHe3cLd_S7faGnTRu9V_aBHaYZ5J2dWUtKyZM",
		);
	});
});

/** A consent's grant, as the stand-in takes it. */
const GRANT = { token: "t", expiresAt: 3_600_000, scopes: [] };

describe("the stand-in's installs", () => {
	it("meet Workers Paid's absence at install, as Cloudflare's will, before making anything", async () => {
		const cloudflare = fakeCloudflare(() => 0);
		const weekend = (await cloudflare.accounts("t")).find((one) => one.id === "acc-unknown-free");
		expect(weekend?.plan).toBe("unknown");
		expect(branchOf(weekend as Account).kind).toBe("install");
		await expect(
			cloudflare.install(GRANT, weekend as Account, { name: "p", location: "auto", by: "me" }),
		).rejects.toBeInstanceOf(NeedsWorkersPaid);
	});

	it("go step by step, wait on the person at their tokens, and go on to done", async () => {
		let clock = 0;
		const cloudflare = fakeCloudflare(() => clock);
		const id = await cloudflare.install(GRANT, account({ id: "acc-new" }), {
			name: "p",
			location: "eu",
			by: "me",
		});
		const at = async (ms: number, installId = id) => {
			clock = ms;
			return (await cloudflare.progress("me", "acc-new", installId)) as NonNullable<
				Awaited<ReturnType<typeof cloudflare.progress>>
			>;
		};
		expect((await at(0)).steps.map((step) => step.state)).toEqual([
			"running",
			"waiting",
			"waiting",
			"waiting",
			"waiting",
			"waiting",
			"waiting",
			"waiting",
			"waiting",
		]);
		expect((await at(2500)).steps.slice(0, 2).map((step) => step.state)).toEqual([
			"done",
			"running",
		]);
		// However long it is left, it waits at its tokens, and makes nothing past them.
		const waiting = await at(60_000);
		expect(waitingOnYou(waiting)?.id).toBe("tokens");
		expect(
			waiting.steps
				.slice(waiting.steps.findIndex((step) => step.id === "tokens") + 1)
				.map((step) => step.state),
		).toEqual(["waiting", "waiting", "waiting", "waiting", "waiting", "waiting"]);
		expect(finished(waiting)).toBe(false);
		// Let them be made, and it goes on from there.
		const resumed = await cloudflare.carryOn(GRANT, "acc-new", id, "me");
		expect(waitingOnYou(await at(60_000, resumed))).toBeUndefined();
		expect(finished(await at(120_000, resumed))).toBe(true);
		await expect(cloudflare.carryOn(GRANT, "elsewhere", id, "me")).rejects.toThrow();
		expect(await cloudflare.progress("me", "elsewhere", id)).toBeNull();
		expect(await cloudflare.progress("me", "acc-new", "not an id")).toBeNull();
	});

	it("fail at the daily job for one name, and stop there", async () => {
		let clock = 0;
		const cloudflare = fakeCloudflare(() => clock);
		const id = await cloudflare.install(GRANT, account(), {
			name: FAKE_FAILING_NAME,
			location: "auto",
			by: "me",
		});
		clock = 60_000;
		const resumed = await cloudflare.carryOn(GRANT, "a", id, "me");
		clock = 120_000;
		const install = await cloudflare.progress("me", "a", resumed);
		expect(failure(install as NonNullable<typeof install>)?.id).toBe("daily");
		expect(install?.steps.at(-1)?.state).toBe("waiting");
	});
});

describe("Cloudflare's API", () => {
	/** A fetch that answers each path from a table, and records what was asked. */
	function api(routes: Record<string, unknown>) {
		const asked: Request[] = [];
		const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			asked.push(request);
			const url = new URL(request.url);
			const key = `${url.pathname.replace("/client/v4", "")}${url.search}`;
			const found = Object.entries(routes).find(([path]) => key === path);
			if (!found)
				return Response.json(
					{ success: false, errors: [{ code: 10000, message: "no" }] },
					{ status: 403 },
				);
			return Response.json(found[1]);
		}) as typeof fetch;
		return {
			asked,
			cloudflare: cloudflareApi({ clientId: "cid", clientSecret: "sec" }, fetcher, () => 0),
		};
	}
	const ok = (result: unknown) => ({ success: true, result });

	it("reads the account's sites' page views last week, the verified bots' share of each, and their names", async () => {
		const { asked, cloudflare } = api({
			"/graphql": {
				data: {
					viewer: {
						accounts: [
							{
								httpRequestsOverviewAdaptiveGroups: [
									{ sum: { pageViews: 700, visits: 300 }, dimensions: { zoneTag: "z1" } },
									{ sum: { pageViews: 70, visits: 50 }, dimensions: { zoneTag: "z2" } },
									{ sum: { pageViews: 0, visits: 0 }, dimensions: { zoneTag: "z3" } },
								],
								// The bots' query: z1's HTML responses, 40 of 100 a verified bot's.
								httpRequestsAdaptiveGroups: [
									{ count: 60, dimensions: { zoneTag: "z1", verifiedBotCategory: "" } },
									{ count: 30, dimensions: { zoneTag: "z1", verifiedBotCategory: "AI Crawler" } },
									{
										count: 10,
										dimensions: { zoneTag: "z1", verifiedBotCategory: "Search Engine Crawler" },
									},
								],
							},
						],
					},
				},
			},
			"/zones?account.id=acc&per_page=50": ok([{ id: "z1", name: "shop.example.com" }]),
		});
		expect(await cloudflare.traffic("tok", "acc")).toEqual({
			days: 7,
			sites: [
				{ zone: "z1", name: "shop.example.com", pageViews: 700, visits: 300, botPageViews: 280 },
				// A zone Cloudflare didn't name, as without zone.read, nor had bots' answers for: its tag, none.
				{ zone: "z2", name: "z2", pageViews: 70, visits: 50, botPageViews: 0 },
			],
		});
		const query = (await asked[0]?.json()) as { variables: Record<string, string> };
		expect(query.variables).toEqual({ account: "acc", since: "1969-12-25", until: "1970-01-01" });
		expect(asked[0]?.headers.get("authorization")).toBe("Bearer tok");
	});

	it("says nothing of the traffic where Cloudflare won't", async () => {
		const refused = api({ "/graphql": { data: null, errors: [{ message: "not authorized" }] } });
		expect(await refused.cloudflare.traffic("tok", "acc")).toBeNull();
		expect(await api({}).cloudflare.traffic("tok", "acc")).toBeNull();
	});

	it("sends the browser to Cloudflare's consent with PKCE and the scopes", () => {
		const url = new URL(
			api({}).cloudflare.authorizeUrl({
				state: "s",
				challenge: "c",
				redirectUri: "https://x/cb",
				scopes: SIGN_IN_SCOPES,
			}),
		);
		expect(url.origin + url.pathname).toBe("https://dash.cloudflare.com/oauth2/auth");
		expect(Object.fromEntries(url.searchParams)).toEqual({
			response_type: "code",
			client_id: "cid",
			redirect_uri: "https://x/cb",
			scope: SIGN_IN_SCOPES.join(" "),
			state: "s",
			code_challenge: "c",
			code_challenge_method: "S256",
		});
	});

	it("trades the code with the client's secret, and keeps an hour at most", async () => {
		const { asked, cloudflare } = api({
			"/oauth2/token": {
				access_token: "tok",
				expires_in: 86_400,
				refresh_token: "ref",
				scope: "user-details.read account-settings.read",
			},
		});
		expect(
			await cloudflare.exchange({ code: "c", verifier: "v", redirectUri: "https://x/cb" }),
		).toEqual({
			token: "tok",
			expiresAt: 3_600_000,
			refreshToken: "ref",
			scopes: ["user-details.read", "account-settings.read"],
		});
		const [request] = asked;
		expect(request?.headers.get("authorization")).toBe(`Basic ${btoa("cid:sec")}`);
		expect(Object.fromEntries(new URLSearchParams(await request?.text()))).toEqual({
			grant_type: "authorization_code",
			code: "c",
			redirect_uri: "https://x/cb",
			code_verifier: "v",
		});
	});

	// No billing scope is offered to third-party clients: every plan is unknown until an install meets it.
	it("reads each account's role and deployments, and lets through what Cloudflare won't say", async () => {
		const tagged = `?tags=${encodeURIComponent(`${DEPLOYMENT_TAG}:yes`)}`;
		const { cloudflare } = api({
			"/accounts?per_page=50": ok([
				{ id: "a1", name: "Paid, admin, installed" },
				{ id: "a2", name: "Free, member" },
				{ id: "a3", name: "Silent" },
			]),
			"/memberships?per_page=50": ok([
				{ account: { id: "a1" }, roles: ["Super Administrator - All Privileges"] },
				{ account: { id: "a2" }, roles: ["Analytics"] },
			]),
			[`/accounts/a1/workers/scripts${tagged}`]: ok([{ id: "plovent" }]),
			"/accounts/a1/workers/subdomain": ok({ subdomain: "team" }),
			[`/accounts/a2/workers/scripts${tagged}`]: ok([]),
		});
		expect(await cloudflare.accounts("t")).toEqual([
			{
				id: "a1",
				name: "Paid, admin, installed",
				plan: "unknown",
				canDeploy: true,
				deployments: [{ name: "plovent", url: "https://plovent.team.workers.dev" }],
			},
			{ id: "a2", name: "Free, member", plan: "unknown", canDeploy: false, deployments: [] },
			{ id: "a3", name: "Silent", plan: "unknown", canDeploy: true, deployments: [] },
		]);
	});

	it("says who signed in, and why a call failed", async () => {
		const { cloudflare } = api({ "/user": ok({ id: "u", email: "a@b.co", extra: 1 }) });
		expect(await cloudflare.person("t")).toEqual({ id: "u", email: "a@b.co" });
		await expect(api({}).cloudflare.person("t")).rejects.toThrow("no");
	});
});

describe("where the install form's location starts", () => {
	it("starts near the person installing", () => {
		expect(locationNear({ country: "DE", continent: "EU", isEUCountry: "1" })).toBe("eu");
		expect(locationNear({ country: "US", continent: "NA" })).toBe("us");
		expect(locationNear({ country: "AU", continent: "OC" })).toBe("oc");
		expect(locationNear({ country: "JP", continent: "AS" })).toBe("apac");
		expect(locationNear({ country: "IN", continent: "AS" })).toBe("apac");
	});

	it("starts on Anywhere where no choice fits, or nothing is known", () => {
		// Europe outside the EU, the Americas beyond the US, the Middle East, Africa.
		expect(locationNear({ country: "GB", continent: "EU", isEUCountry: "0" })).toBe("auto");
		expect(locationNear({ country: "CA", continent: "NA" })).toBe("auto");
		expect(locationNear({ country: "AE", continent: "AS" })).toBe("auto");
		expect(locationNear({ country: "KE", continent: "AF" })).toBe("auto");
		expect(locationNear({})).toBe("auto");
	});
});
