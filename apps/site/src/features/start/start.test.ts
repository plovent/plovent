import { describe, expect, it } from "vitest";

import {
	type Cloudflare,
	DOMAIN_SCOPES,
	FAKE_FAILING_NAME,
	fakeCloudflare,
	type Grant,
	INSTALL_SCOPES,
	InstallRefused,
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
	siteHostsCommand,
	stepsOf,
	tablePartsOf,
	waitingOnYou,
} from "./install.ts";
import { domainOf } from "./installer/capture.ts";
import { RENEW_SCOPE } from "./installer/oauth.ts";
import {
	type Account,
	branchOf,
	locationNear,
	nameProblem,
	statusOf,
	waitlistEntry,
} from "./journey.ts";
import { HOLD_MS } from "./installer/grant.ts";
import { challengeOf, seal, unseal } from "./seal.ts";
import type { Trip } from "./session.ts";
import {
	afterSignIn,
	BACK_MS,
	backForRun,
	type Session,
	signedIn,
	untilOf,
	watching,
	withoutToken,
} from "./session-state.ts";
import {
	asksForMore,
	backFrom,
	begunBy,
	carrying,
	type Intent,
	intentOf,
	land,
	type Served,
	scopesOf,
	servedTo,
} from "./trip.ts";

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
				"acme_analytics_person_distinct_ids",
				"acme_analytics_person_event_revenue",
			],
			datasets: "acme_analytics",
			bucket: "acme-analytics-events",
			ingestQueue: "acme-analytics-ingest",
			urgentQueue: "acme-analytics-ingest-urgent",
			evaluationsQueue: "acme-analytics-evaluations",
			ingestDeadLetters: "acme-analytics-ingest-dlq",
			queue: "acme-analytics-destinations",
			destinationsDeadLetters: "acme-analytics-destinations-dlq",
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
		// One character changed, away from the end, where every character is six whole bits:
		// the last two can spell the same bytes as another pair, and then nothing was changed.
		const at = sealed.length - 8;
		const changed = `${sealed.slice(0, at)}${sealed[at] === "A" ? "B" : "A"}${sealed.slice(at + 1)}`;
		expect(await unseal(changed, "secret", 1000)).toBeNull();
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

describe("naming a site's hosts, which no install is told and none can set", () => {
	const URL = "https://plovent.acme.workers.dev";
	const sets = (hosts: string[]) => `--json '${JSON.stringify({ site_hosts: hosts })}'`;

	it("says the command that sets the project's site_hosts, at the deployment's own address, for the person's token", () => {
		expect(siteHostsCommand(URL)).toBe(
			`curl -X PATCH ${URL}/v0/project/settings -H "authorization: Bearer $ADMIN_TOKEN" ${sets(["www.example.com"])}`,
		);
		// An install's address, its dashboard's root or a page of it: the API's is the same.
		for (const url of [`${URL}/`, `${URL}/install`])
			expect(siteHostsCommand(url)).toBe(siteHostsCommand(URL));
		// The domain capture was just served from, the main one first where there are more.
		expect(siteHostsCommand(URL, ["shop.example.com"])).toContain(sets(["shop.example.com"]));
		expect(siteHostsCommand(URL, [" Shop.Example.com ", "example.com"])).toContain(
			sets(["shop.example.com", "example.com"]),
		);
		expect(siteHostsCommand(URL, [domainOf("https://Example.com/x") ?? ""])).toContain(
			sets(["example.com"]),
		);
	});

	it("writes nothing into the command but a host's name, as the setting takes one", () => {
		for (const not of [
			"https://example.com",
			"example.com/_p",
			"example.com:8443",
			"*.example.com",
			"-a.example.com",
			"localhost",
			"example.com'; rm -rf ~ #",
			'"$(id)".example.com',
			"",
		]) {
			expect(siteHostsCommand(URL, [not, "example.com"]), not).toContain(sets(["example.com"]));
			// None left: the placeholder, never what was sent.
			expect(siteHostsCommand(URL, [not]), not).toBe(siteHostsCommand(URL));
		}
	});
});

describe("the session: who the person is, and the token signing in gave", () => {
	const ME = { id: "p1", email: "me@example.com" };
	const HOUR = 3_600_000;
	const NOW = 1_000_000_000;
	const signIn = (at = NOW) => ({ person: ME, token: "read", expiresAt: at + HOUR });
	/** A run begun fifty minutes into the session, its sign-in held a day from then at most. */
	const BEGAN = NOW + 50 * 60_000;
	const run = (session: Session, at = BEGAN + 1000) =>
		watching(session, BEGAN + HOLD_MS, at) as Session;

	it("lasts its token's hour where no run is watched, as it did", () => {
		const session = afterSignIn(signIn(), null);
		expect(untilOf(session)).toBe(NOW + HOUR);
		expect(signedIn(session, NOW + HOUR - 1)).toBe(true);
		expect(signedIn(session, NOW + HOUR)).toBe(false);
		// A run that says nothing of how long it is theirs, or whose time is up, changes nothing.
		expect(watching(session, undefined, NOW)).toBeNull();
		expect(watching(session, NOW - 1, NOW)).toBeNull();
	});

	it("knows the person for as long as a run of theirs they watch stays theirs, its token still lapsing at its hour and never the run's", () => {
		const session = run(afterSignIn(signIn(), null));
		expect(session.token).toBe("read");
		expect(untilOf(session)).toBe(BEGAN + HOLD_MS);
		// Ten minutes on the token's hour is up: Cloudflare is asked nothing, the person still known.
		expect(signedIn(session, NOW + HOUR + 1)).toBe(false);
		expect(untilOf(session)).toBeGreaterThan(NOW + HOUR + 1);
		// Sealed once a run, not at each read; and no run keeps them longer than a day from now.
		expect(watching(session, BEGAN + HOLD_MS, BEGAN + 2000)).toBeNull();
		expect(untilOf(watching(session, NOW + 400 * HOUR, BEGAN + 2000) as Session)).toBe(
			BEGAN + 2000 + HOLD_MS,
		);
	});

	it("keeps a run's longer standing through signing in again, and not another person's", () => {
		const running = run(afterSignIn(signIn(), null));
		const again = afterSignIn({ ...signIn(NOW + 2 * HOUR), token: "fresh" }, running);
		expect(again).toMatchObject({ token: "fresh", tokenExpiresAt: NOW + 3 * HOUR });
		expect(untilOf(again)).toBe(BEGAN + HOLD_MS);
		const other = afterSignIn({ ...signIn(), person: { ...ME, id: "p2" } }, running);
		expect(untilOf(other)).toBe(NOW + HOUR);
	});

	it("drops a token Cloudflare no longer takes, the person known only where a run keeps them so", () => {
		expect(withoutToken(afterSignIn(signIn(), null), NOW + HOUR)).toBeNull();
		const running = run(afterSignIn(signIn(), null));
		expect(withoutToken(running, BEGAN + 60_000)).toEqual({
			person: ME,
			token: "",
			tokenExpiresAt: 0,
			until: BEGAN + HOLD_MS,
		});
		expect(signedIn(withoutToken(running, BEGAN + 60_000) as Session, BEGAN + 60_000)).toBe(false);
		expect(withoutToken(running, BEGAN + HOLD_MS)).toBeNull();
	});

	it("knows who Cloudflare signed in for a run they began where the cookie lapsed on the way, with no token, and leaves a session still standing as it is", () => {
		// Fifty-five minutes in they began a run; back from Cloudflare's consent, the hour was up.
		const BACK = NOW + HOUR + 2 * 60_000;
		const back = backForRun(ME, null, BACK) as Session;
		expect(back).toEqual({ person: ME, token: "", tokenExpiresAt: 0, until: BACK + BACK_MS });
		// Nothing of the run's sign-in, or of any: to Cloudflare, signed out.
		expect(signedIn(back, BACK)).toBe(false);
		// The run's screen, read, keeps them as long as the run stays theirs, a day at most.
		expect(watching(back, BACK + HOLD_MS, BACK + 1000)).toEqual({
			...back,
			until: BACK + HOLD_MS,
		});
		expect(untilOf(watching(back, BACK + 400 * HOUR, BACK + 1000) as Session)).toBe(
			BACK + 1000 + HOLD_MS,
		);
		// Never read, as where the run was not theirs after all, it is gone with the trip's own time.
		expect(untilOf(back)).toBeLessThan(BACK + HOUR);
		// A session still standing stays: theirs with its token, theirs known for a run, another's.
		const mine = afterSignIn(signIn(), null);
		expect(backForRun(ME, mine, NOW + 1)).toBeNull();
		expect(backForRun(ME, withoutToken(run(mine), BEGAN + 60_000), BEGAN + 60_000)).toBeNull();
		expect(backForRun({ ...ME, id: "p2" }, mine, NOW + 1)).toBeNull();
	});

	it("reads a cookie sealed before the two lapsed apart as it was: signed in while it lasts", () => {
		const old: Session = { person: ME, token: "read" };
		expect(signedIn(old, NOW)).toBe(true);
		expect(withoutToken(old, NOW)).toBeNull();
		// Watching a run from one: known for the run, the token's own end no longer known, so
		// Cloudflare's refusal is what ends it (server.ts's `accountsOf`).
		expect(run(old)).toEqual({ person: ME, token: "read", until: BEGAN + HOLD_MS });
	});
});

describe("a trip to Cloudflare's consent and back", () => {
	const PERSON = { id: "fake-person", email: "you@example.com" };
	const INSTALL: Intent = { install: { accountId: "acc-new", name: "plovent", location: "eu" } };
	/** A trip as the person's session begins one, and the code the stand-in's consent answers it with. */
	const trip = (intent: Intent, by: string | null = PERSON.id): Trip => ({
		state: "s",
		verifier: "v",
		...(by === null ? {} : { by }),
		...intent,
	});
	const codeFor = (scopes: readonly string[]) => `fake ${scopes.join(" ")}`;
	/** The stand-in, noting what was begun in it and which grants it was told to let go of. */
	function standIn(over: Partial<Cloudflare> = {}) {
		const base = fakeCloudflare(() => 0);
		const letGo: Grant[] = [];
		const begun: string[] = [];
		const cloudflare: Cloudflare = {
			...base,
			install: async (...args) => {
				begun.push("install");
				return base.install(...args);
			},
			update: async (...args) => {
				begun.push("update");
				return base.update(...args);
			},
			uninstall: async (...args) => {
				begun.push("uninstall");
				return base.uninstall(...args);
			},
			serveCapture: async (...args) => {
				begun.push("serve");
				return base.serveCapture(...args);
			},
			carryOn: async (...args) => {
				begun.push("carry");
				return base.carryOn(...args);
			},
			remove: async (...args) => {
				begun.push("remove");
				return base.remove(...args);
			},
			letGo: async (grant) => {
				letGo.push(grant);
			},
			...over,
		};
		return { cloudflare, letGo, begun };
	}
	const back = (cloudflare: Cloudflare, journey: Trip, scopes = scopesOf(journey)) =>
		land(cloudflare, journey, codeFor(scopes), "https://x/auth/cloudflare/callback");

	it("lets a link sign in and no more: what once began a run from one is refused", () => {
		expect(asksForMore(new URLSearchParams(""))).toBe(false);
		for (const link of [
			"account=a&uninstall=plovent&confirm=plovent&data=1",
			"account=a&update=plovent",
			"account=a&serve=plovent&domain=example.com",
			"account=a&name=plovent&location=eu",
			"account=a&retry=install-1",
			"account=a&tokens=install-1",
			"account=a&remove=install-1",
			"uninstall=plovent",
		])
			expect(asksForMore(new URLSearchParams(link)), link).toBe(true);
	});

	it("signing in reads and can't renew; a run asks for all it takes at once, and to renew", () => {
		expect(scopesOf()).toEqual([...SIGN_IN_SCOPES, ...TRAFFIC_SCOPES]);
		const run = scopesOf(INSTALL);
		for (const scope of [...INSTALL_SCOPES, ...TOKEN_SCOPES, RENEW_SCOPE])
			expect(run, scope).toContain(scope);
		expect(run).not.toContain("workers-routes.write");
		// A removal takes any route serving its capture; serving it asks for no more than that takes.
		const removal = scopesOf({ uninstall: { accountId: "a", name: "plovent", data: false } });
		for (const scope of DOMAIN_SCOPES) expect(removal, scope).toContain(scope);
		const serving = scopesOf({ serve: { accountId: "a", name: "plovent", domain: "example.com" } });
		expect(serving).toContain(INSTALL_SCOPES[0]);
		for (const scope of [INSTALL_SCOPES[1], TOKEN_SCOPES[0], RENEW_SCOPE])
			expect(serving, scope).not.toContain(scope);
	});

	it("asks a removal carried on for the zone scopes its consent had, to take its capture's routes, and no install for them", () => {
		const carry = { accountId: "a", installId: "i", tokens: false, remove: false };
		const removing = { removal: { data: true } };
		// A removal that stopped and is carried on: as removing asked.
		const carried = carrying({ carry }, removing);
		expect(carried).toEqual({ carry: { ...carry, zones: true } });
		for (const scope of DOMAIN_SCOPES) expect(scopesOf(carried)).toContain(scope);
		expect(scopesOf(carried)).toEqual(
			expect.arrayContaining(scopesOf({ uninstall: { accountId: "a", name: "n", data: true } })),
		);
		// An install or an update carried on, one not theirs to read, and any other run: as they were.
		for (const run of [{}, { update: { to: "v2" } }, null])
			expect(carrying({ carry }, run)).toEqual({ carry });
		// Its zones' names it reads already, for the estimate; their routes it does not.
		expect(scopesOf({ carry })).not.toContain("workers-routes.write");
		expect(scopesOf({ carry })).not.toContain("dns.read");
		const update: Intent = { update: { accountId: "a", name: "n" } };
		expect(carrying(update, removing)).toBe(update);
	});

	it("checks what a screen asks to begin: a removal's name typed, a domain that is one", () => {
		expect(
			intentOf({
				kind: "uninstall",
				accountId: "a",
				name: "plovent",
				confirm: " plovent ",
				data: true,
			}),
		).toEqual({ uninstall: { accountId: "a", name: "plovent", data: true } });
		for (const confirm of ["", "ploven", "Plovent"])
			expect(
				intentOf({ kind: "uninstall", accountId: "a", name: "plovent", confirm, data: true }),
			).toEqual({ problem: "Type the deployment's name exactly to remove it." });
		// Only `true` deletes the data: anything else sent keeps it.
		expect(
			intentOf({
				kind: "uninstall",
				accountId: "a",
				name: "plovent",
				confirm: "plovent",
				data: "1" as unknown as boolean,
			}),
		).toEqual({ uninstall: { accountId: "a", name: "plovent", data: false } });
		expect(intentOf({ kind: "update", accountId: "a", name: "plovent" })).toEqual({
			update: { accountId: "a", name: "plovent" },
		});
		expect(
			intentOf({ kind: "serve", accountId: "a", name: "plovent", domain: "https://Example.com/x" }),
		).toEqual({ serve: { accountId: "a", name: "plovent", domain: "example.com" } });
		expect(
			intentOf({ kind: "serve", accountId: "a", name: "plovent", domain: "not a domain" }),
		).toHaveProperty("problem");
		// Removing what a stopped install made deletes its tokens, so asks for what they take.
		expect(intentOf({ kind: "carry", accountId: "a", installId: "i", why: "remove" })).toEqual({
			carry: { accountId: "a", installId: "i", tokens: true, remove: true },
		});
		expect(intentOf({ kind: "carry", accountId: "a", installId: "i", why: "retry" })).toEqual({
			carry: { accountId: "a", installId: "i", tokens: false, remove: false },
		});
		// Whatever else is sent begins nothing.
		for (const sent of [
			{ kind: "update", accountId: "", name: "plovent" },
			{ kind: "update", accountId: "a", name: ["plovent"] },
			{ kind: "carry", accountId: "a", installId: "i", why: "else" },
			{ kind: "install", accountId: "a", name: "plovent" },
			{},
		])
			expect(intentOf(sent as never), JSON.stringify(sent)).toHaveProperty("problem");
	});

	it("starts the session of someone signing in, which is the grant's to keep", async () => {
		const { cloudflare, letGo, begun } = standIn();
		expect(await back(cloudflare, trip({}, null))).toEqual({
			to: "/start",
			session: { person: PERSON, token: "fake", expiresAt: 3_600_000 },
		});
		expect(letGo).toEqual([]);
		expect(begun).toEqual([]);
	});

	it("starts a run the person began from their session, its sign-in the run's and never the session's", async () => {
		const { cloudflare, letGo, begun } = standIn();
		const landing = await back(cloudflare, trip(INSTALL));
		expect(landing.to).toMatch(/^\/start\/acc-new\/install\/[^/?]+$/u);
		expect(landing.session).toBeUndefined();
		expect(begun).toEqual(["install"]);
		expect(letGo).toEqual([]);
		for (const [intent, what] of [
			[{ update: { accountId: "acc-installed", name: "plovent" } }, "update"],
			[{ uninstall: { accountId: "acc-installed", name: "plovent", data: true } }, "uninstall"],
		] as const) {
			const again = standIn();
			const landed = await back(again.cloudflare, trip(intent));
			expect(landed.to, what).toMatch(/^\/start\/acc-installed\/install\//u);
			expect(landed.session, what).toBeUndefined();
			expect(again.begun, what).toEqual([what]);
			expect(again.letGo, what).toEqual([]);
		}
	});

	it("says who began a run it set going, the person Cloudflare just signed in, and no one where no run was", async () => {
		// A stopped install of the stand-in's, to carry on or have what it made removed.
		const stopped = await fakeCloudflare(() => 0).install(
			{ token: "fake", expiresAt: 0, scopes: [] },
			{ id: "acc-new", name: "Personal", plan: "paid", canDeploy: true, deployments: [] },
			{ name: "plovent", location: "eu", by: PERSON.id },
		);
		for (const intent of [
			INSTALL,
			{ update: { accountId: "acc-installed", name: "plovent" } },
			{ uninstall: { accountId: "acc-installed", name: "plovent", data: true } },
			{ carry: { accountId: "acc-new", installId: stopped, tokens: true } },
			{ carry: { accountId: "acc-new", installId: stopped, tokens: true, remove: true } },
		] satisfies Intent[]) {
			const landing = await back(standIn().cloudflare, trip(intent));
			// Who they are, and nothing of the sign-in, which is the run's.
			expect(landing, JSON.stringify(intent)).toEqual({ to: landing.to, began: PERSON });
			expect(landing.to, JSON.stringify(intent)).toMatch(/^\/start\/[^/]+\/install\/[^/?]+$/u);
		}
		// Signing in starts its own session; capture served is no run; and a run not begun says no one.
		expect((await back(standIn().cloudflare, trip({}, null))).began).toBeUndefined();
		const serve = { serve: { accountId: "acc-installed", name: "plovent", domain: "example.com" } };
		expect((await back(standIn().cloudflare, trip(serve))).began).toBeUndefined();
		expect((await back(standIn().cloudflare, trip(INSTALL, "someone-else"))).began).toBeUndefined();
		const offTokens = scopesOf(INSTALL).filter((scope) => scope !== TOKEN_SCOPES[0]);
		expect((await back(standIn().cloudflare, trip(INSTALL), offTokens)).began).toBeUndefined();
		const refused = standIn({
			install: async () => {
				throw new InstallRefused("taken", "taken", ["worker"]);
			},
		});
		expect((await back(refused.cloudflare, trip(INSTALL))).began).toBeUndefined();
	});

	it("runs nothing for a trip no session began, or one another person's began, and lets its sign-in go", async () => {
		for (const by of [null, "someone-else"])
			for (const intent of [
				INSTALL,
				{ update: { accountId: "acc-installed", name: "plovent" } },
				{ uninstall: { accountId: "acc-installed", name: "plovent", data: true } },
				{ serve: { accountId: "acc-installed", name: "plovent", domain: "example.com" } },
				{ carry: { accountId: "acc-new", installId: "i", tokens: true, remove: true } },
			] satisfies Intent[]) {
				const { cloudflare, letGo, begun } = standIn();
				const journey = trip(intent, by);
				expect(begunBy(journey, PERSON)).toBe(false);
				const landing = await back(cloudflare, journey);
				expect(landing.to, JSON.stringify(intent)).toBe(backFrom(journey, "someone-else"));
				expect(landing.session).toBeUndefined();
				expect(begun, JSON.stringify(intent)).toEqual([]);
				expect(letGo.map((grant) => grant.token)).toEqual(["fake"]);
			}
	});

	it("lets go of a sign-in no run took: a permission left off, an account that can't take it, a refusal", async () => {
		const narrowed = standIn();
		const offTokens = scopesOf(INSTALL).filter((scope) => scope !== TOKEN_SCOPES[0]);
		expect((await back(narrowed.cloudflare, trip(INSTALL), offTokens)).to).toBe(
			"/start/acc-new?error=tokens-off&name=plovent&location=eu",
		);
		const offWorkers = scopesOf(INSTALL).filter((scope) => scope !== INSTALL_SCOPES[0]);
		expect((await back(narrowed.cloudflare, trip(INSTALL), offWorkers)).to).toMatch(
			/error=narrowed/u,
		);
		// An account with a deployment already takes no install.
		const there = { install: { accountId: "acc-installed", name: "second", location: "eu" } };
		expect((await back(narrowed.cloudflare, trip(there as Intent))).to).toMatch(
			/error=unavailable-install/u,
		);
		expect(narrowed.begun).toEqual([]);
		expect(narrowed.letGo).toHaveLength(3);
		// Refused before anything was made, as where its names are taken.
		const taken = standIn({
			install: async () => {
				throw new InstallRefused("taken", "taken", ["worker"]);
			},
		});
		expect((await back(taken.cloudflare, trip(INSTALL))).to).toBe(
			"/start/acc-new?error=taken&name=plovent&location=eu&taken=worker",
		);
		expect(taken.letGo).toHaveLength(1);
		// Not a stopped install's to carry on: nothing took the sign-in.
		const running = standIn({
			carryOn: async () => {
				throw new Error("not stopped");
			},
		});
		const carry = { carry: { accountId: "acc-new", installId: "i", tokens: false } };
		expect((await back(running.cloudflare, trip(carry))).to).toBe(
			"/start/acc-new/install/i?error=failed",
		);
		expect(running.letGo).toHaveLength(1);
	});

	it("serves capture at once, lets the sign-in go, and says so only as the site's own sealed word", async () => {
		const { cloudflare, letGo, begun } = standIn();
		const serve = { serve: { accountId: "acc-installed", name: "plovent", domain: "example.com" } };
		const landing = await back(cloudflare, trip(serve));
		const served: Served = {
			by: PERSON.id,
			accountId: "acc-installed",
			name: "plovent",
			at: "https://example.com/_p",
		};
		expect(landing).toEqual({ to: "/start/acc-installed", served });
		expect(begun).toEqual(["serve"]);
		expect(letGo).toHaveLength(1);
		// What the account's screen shows: the sealed notice, to its person, on its account.
		const sealed = await seal(served, "secret", 2000);
		const shown = { name: "plovent", at: "https://example.com/_p" };
		expect(servedTo(await unseal<Served>(sealed, "secret", 1000), PERSON, "acc-installed")).toEqual(
			shown,
		);
		expect(
			servedTo(await unseal<Served>(sealed, "secret", 1000), PERSON, "acc-two"),
		).toBeUndefined();
		expect(
			servedTo(
				await unseal<Served>(sealed, "secret", 1000),
				{ ...PERSON, id: "other" },
				"acc-installed",
			),
		).toBeUndefined();
		// A link's own word for it, unsealed, shows nothing.
		expect(
			servedTo(
				await unseal<Served>("https://evil.example/_p", "secret", 1000),
				PERSON,
				"acc-installed",
			),
		).toBeUndefined();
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
			"/accounts?per_page=50&page=1": ok([
				{ id: "a1", name: "Paid, admin, installed" },
				{ id: "a2", name: "Free, member" },
				{ id: "a3", name: "Silent" },
			]),
			"/memberships?per_page=50&page=1": ok([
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

	it("reads every page of a person's accounts and roles, not the first fifty alone", async () => {
		const first = Array.from({ length: 50 }, (_, at) => ({ id: `a${at}`, name: `Account ${at}` }));
		const { asked, cloudflare } = api({
			"/accounts?per_page=50&page=1": ok(first),
			"/accounts?per_page=50&page=2": ok([{ id: "a50", name: "The fifty-first" }]),
			"/memberships?per_page=50&page=1": ok(
				first.map((account) => ({ account: { id: account.id }, roles: ["Analytics"] })),
			),
			"/memberships?per_page=50&page=2": ok([{ account: { id: "a50" }, roles: ["Administrator"] }]),
		});
		const accounts = await cloudflare.accounts("t");
		expect(accounts).toHaveLength(51);
		expect(accounts.at(-1)).toMatchObject({ id: "a50", name: "The fifty-first", canDeploy: true });
		expect(accounts[0]?.canDeploy).toBe(false);
		// A page short of full is the last: no third is asked for.
		expect(asked.some((request) => request.url.includes("page=3"))).toBe(false);
	});

	it("lets go of a grant no run took: its refresh token revoked, or its token alone, and asked again where Cloudflare is busy", async () => {
		const asked: Record<string, string>[] = [];
		let busy = 1;
		const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
			expect(new Request(input).url).toBe("https://dash.cloudflare.com/oauth2/revoke");
			asked.push(Object.fromEntries(new URLSearchParams(init?.body as URLSearchParams)));
			return new Response(null, { status: busy-- > 0 ? 503 : 200 });
		}) as typeof fetch;
		const cloudflare = cloudflareApi({ clientId: "cid", clientSecret: "sec" }, fetcher, () => 0);
		await cloudflare.letGo({ token: "tok", expiresAt: 0, refreshToken: "ref", scopes: [] });
		const refresh = { token: "ref", token_type_hint: "refresh_token" };
		expect(asked).toEqual([refresh, refresh]);
		await cloudflare.letGo({ token: "tok", expiresAt: 0, scopes: [] });
		expect(asked.at(-1)).toEqual({ token: "tok", token_type_hint: "access_token" });
		// Never an error of its own: its token lapses within the hour whatever Cloudflare says.
		busy = Infinity;
		await expect(
			cloudflare.letGo({ token: "tok", expiresAt: 0, refreshToken: "ref", scopes: [] }),
		).resolves.toBeUndefined();
	});

	it("says who signed in, and why a call failed", async () => {
		const { cloudflare } = api({ "/user": ok({ id: "u", email: "a@b.co", extra: 1 }) });
		expect(await cloudflare.person("t")).toEqual({ id: "u", email: "a@b.co" });
		await expect(api({}).cloudflare.person("t")).rejects.toThrow("no");
	});
});

describe("the hosted waitlist", () => {
	it("takes an address and a reason of the screens' own, and nothing else that is sent", () => {
		expect(waitlistEntry({ email: " You@Example.com ", reason: "free_plan" })).toEqual({
			email: "you@example.com",
			reason: "free_plan",
		});
		for (const email of [
			"",
			"not an address",
			"a@b",
			["a@b.co"],
			3,
			undefined,
			`${"a".repeat(250)}@b.co`,
		])
			expect(waitlistEntry({ email, reason: "free_plan" }), String(email)).toBeNull();
		// A reason that isn't a short word of its own is left out, however much was sent as one.
		for (const reason of [["x".repeat(1_000_000)], "x".repeat(41), "<b>", { a: 1 }, undefined])
			expect(waitlistEntry({ email: "a@b.co", reason })).toEqual({ email: "a@b.co", reason: "" });
		expect(waitlistEntry(null)).toBeNull();
		expect(waitlistEntry("a@b.co")).toBeNull();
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
