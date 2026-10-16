/**
 * The safe deploy against wrangler and the quick checks held in memory: what
 * it runs, in what order, and what it does when a version fails its checks,
 * before it serves or after; and the quick checks themselves, against a
 * stand-in Worker.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	changesObjectClasses,
	deploy,
	type Io,
	migrationsWaiting,
	type Options,
	runningImage,
	servingVersion,
	type Target,
	targetOf,
	uploadedVersion,
} from "./deploy.ts";
import { type Check, overrideHeader, quickChecks, untilPassing } from "./smoke.ts";

const CURRENT = "11111111-1111-4111-8111-111111111111";
const NEW = "22222222-2222-4222-8222-222222222222";

const EDGE: Target = {
	app: "edge-self",
	dir: "apps/edge-self",
	kind: "api",
	worker: "plovent-test",
	url: "https://plovent-test.example.workers.dev",
	container: {
		application: "plovent-test-dailyjob",
		image: "registry.cloudflare.com/acct/plovent-daily:abc1234",
	},
};
const AUTH: Target = {
	app: "auth",
	dir: "apps/auth",
	kind: "auth",
	worker: "plovent-test-auth",
	url: "https://plovent-test-auth.example.workers.dev",
	database: "plovent-test-auth",
};
const OPTIONS: Options = { waitMs: 60_000, migrate: false, dryRun: false };

/** Wrangler and the checks, scripted: each command's answer by how it starts, and checks by round. */
function harness(
	answers: Record<string, { code?: number; out: string }>,
	checks: (round: number, override: string | undefined) => boolean,
) {
	const ran: string[] = [];
	const lines: string[] = [];
	let round = 0;
	let clock = 0;
	const io: Io = {
		wrangler: async (_dir, args) => {
			const command = args.join(" ");
			ran.push(command);
			const key = Object.keys(answers).find((prefix) => command.startsWith(prefix));
			const answer = key ? answers[key] : undefined;
			return { code: answer?.code ?? 0, out: answer?.out ?? "" };
		},
		dailyImage: async () => ({ code: 0, out: "" }),
		checks: async (options) => {
			round++;
			const ok = checks(round, options.override?.version);
			return [{ name: "the OpenAPI document", ok, detail: ok ? "200" : "answered 404, not 200" }];
		},
		sleep: async (ms) => void (clock += ms),
		now: () => clock,
		log: (line) => void lines.push(line),
	};
	return { io, ran, lines };
}

const STATUS = {
	out: JSON.stringify({ id: "d1", versions: [{ version_id: CURRENT, percentage: 100 }] }),
};
const UPLOADED = { out: `Uploaded plovent-test (3.2 sec)\nWorker Version ID: ${NEW}\n` };

describe("what wrangler says", () => {
	it("is read for the version uploaded, the one serving, and what waits", () => {
		expect(uploadedVersion(UPLOADED.out)).toBe(NEW);
		expect(uploadedVersion("✘ [ERROR] something")).toBeNull();
		expect(
			servingVersion(
				JSON.stringify({
					versions: [
						{ version_id: NEW, percentage: 0 },
						{ version_id: CURRENT, percentage: 100 },
					],
				}),
			),
		).toBe(CURRENT);
		expect(servingVersion("✘ [ERROR] The Worker plovent-test has no deployments.")).toBeNull();
		expect(
			changesObjectClasses(
				"Versions of Worker bundles that change Durable Object class lifecycle cannot be uploaded",
			),
		).toBe(true);
		expect(migrationsWaiting("✅ No migrations to apply!")).toBe(false);
		expect(migrationsWaiting("Migrations to be applied:\n│ 0003_better_auth.sql │")).toBe(true);
		expect(
			runningImage(
				JSON.stringify([
					{
						id: "a",
						name: "plovent-test-dailyjob",
						image: "registry.cloudflare.com/acct/plovent-daily:old",
					},
				]),
				"plovent-test-dailyjob",
			),
		).toBe("registry.cloudflare.com/acct/plovent-daily:old");
	});

	it("reads each Worker from its own config", () => {
		const edge = targetOf(
			"edge-self",
			readFileSync(new URL("../apps/edge-self/wrangler.jsonc", import.meta.url), "utf8"),
		);
		expect(edge).toMatchObject({
			worker: "plovent-test",
			kind: "api",
			url: "https://plovent-test.example.workers.dev",
		});
		expect(edge.container?.application).toBe("plovent-test-dailyjob");
		const auth = targetOf(
			"auth",
			readFileSync(new URL("../apps/auth/wrangler.jsonc", import.meta.url), "utf8"),
		);
		expect(auth).toMatchObject({
			worker: "plovent-test-auth",
			kind: "auth",
			database: "plovent-test-auth",
		});
		expect(() => targetOf("site", "{}")).toThrow("edge-self or auth");
	});
});

describe("a deploy", () => {
	it("uploads, checks the version at 0% through an override, then gives it the traffic and checks again", async () => {
		const { io, ran } = harness(
			{
				"deployments status": STATUS,
				"versions upload": UPLOADED,
				"containers list": {
					out: JSON.stringify([{ name: "plovent-test-dailyjob", image: EDGE.container?.image }]),
				},
			},
			() => true,
		);
		expect(await deploy(EDGE, OPTIONS, io)).toBe(0);
		expect(ran).toEqual([
			"deployments status --json",
			"versions upload --message scripts/deploy.ts edge-self",
			`versions deploy ${NEW}@0% ${CURRENT}@100% --yes --message scripts/deploy.ts edge-self: checking`,
			`versions deploy ${NEW}@100% --yes --message scripts/deploy.ts edge-self`,
			"containers list --json",
			// The container's image unchanged: the triggers alone, which a version does not carry.
			"triggers deploy",
		]);
	});

	it("asks again through the minute a version takes to reach every location", async () => {
		const { io, lines } = harness(
			{
				"deployments status": STATUS,
				"versions upload": UPLOADED,
				"containers list": { out: "[]" },
			},
			(round) => round > 3,
		);
		expect(await deploy({ ...EDGE, container: undefined }, OPTIONS, io)).toBe(0);
		expect(lines.filter((line) => line.includes("again in 10 s"))).toHaveLength(3);
	});

	it("never lets a version that fails its checks serve: the previous one serves alone again", async () => {
		const { io, ran, lines } = harness(
			{ "deployments status": STATUS, "versions upload": UPLOADED },
			(_round, override) => override === undefined,
		);
		expect(await deploy(EDGE, OPTIONS, io)).toBe(1);
		expect(ran.at(-1)).toBe(
			`versions deploy ${CURRENT}@100% --yes --message scripts/deploy.ts edge-self: failed its checks`,
		);
		expect(ran.some((command) => command.startsWith(`versions deploy ${NEW}@100%`))).toBe(false);
		expect(lines.at(-1)).toContain("never served");
	});

	it("puts the previous version back where the new one fails once it serves", async () => {
		const { io, ran } = harness(
			{
				"deployments status": STATUS,
				"versions upload": UPLOADED,
				"containers list": { out: "[]" },
			},
			(_round, override) => override !== undefined,
		);
		expect(
			await deploy({ ...EDGE, container: undefined }, { ...OPTIONS, waitMs: 20_000 }, io),
		).toBe(1);
		expect(ran.at(-1)).toBe(
			`versions deploy ${CURRENT}@100% --yes --message scripts/deploy.ts edge-self: rolled back`,
		);
	});

	it("rolls out the daily job's container where its image changed, with `wrangler deploy`", async () => {
		const { io, ran } = harness(
			{
				"deployments status": STATUS,
				"versions upload": UPLOADED,
				"containers list": {
					out: JSON.stringify([
						{
							name: "plovent-test-dailyjob",
							image: "registry.cloudflare.com/acct/plovent-daily:old",
						},
					]),
				},
			},
			() => true,
		);
		expect(await deploy(EDGE, OPTIONS, io)).toBe(0);
		expect(ran).toContain("deploy --message scripts/deploy.ts edge-self: the daily job's image");
		expect(ran).not.toContain("triggers deploy");
	});

	it("stops at a version that changes a Durable Object class, saying how to deploy it", async () => {
		const { io, ran, lines } = harness(
			{
				"deployments status": STATUS,
				"versions upload": {
					code: 1,
					out: "✘ [ERROR] Versions of Worker bundles that change Durable Object class lifecycle cannot be uploaded",
				},
			},
			() => true,
		);
		expect(await deploy(EDGE, OPTIONS, io)).toBe(1);
		expect(ran.some((command) => command.startsWith("versions deploy"))).toBe(false);
		expect(lines.at(-1)).toContain("deploy:direct");
	});

	it("stops where there is no deployment yet: a Worker's first deploy is a direct one", async () => {
		const { io, ran, lines } = harness(
			{
				"deployments status": {
					code: 1,
					out: "✘ [ERROR] The Worker plovent-test has no deployments.",
				},
			},
			() => true,
		);
		expect(await deploy(EDGE, OPTIONS, io)).toBe(1);
		expect(ran).toEqual(["deployments status --json"]);
		expect(lines.at(-1)).toContain("first deploy");
	});

	it("stops where the daily job's image is older than its scripts", async () => {
		const { io, ran } = harness({}, () => true);
		io.dailyImage = async () => ({ code: 1, out: "stale: rebuild it" });
		expect(await deploy(EDGE, OPTIONS, io)).toBe(1);
		expect(ran).toEqual([]);
	});

	it("applies the auth Worker's waiting D1 migrations first, only when told to", async () => {
		const answers = {
			"deployments status": STATUS,
			"d1 migrations list": { out: "Migrations to be applied:\n0003_better_auth.sql" },
			"versions upload": UPLOADED,
		};
		const refused = harness(answers, () => true);
		expect(await deploy(AUTH, OPTIONS, refused.io)).toBe(1);
		expect(refused.lines.at(-1)).toContain("--migrate");
		expect(refused.ran.some((command) => command.startsWith("versions upload"))).toBe(false);

		const told = harness(answers, () => true);
		expect(await deploy(AUTH, { ...OPTIONS, migrate: true }, told.io)).toBe(0);
		expect(told.ran.slice(0, 4)).toEqual([
			"deployments status --json",
			"d1 migrations list plovent-test-auth --remote",
			"d1 migrations apply plovent-test-auth --remote",
			"versions upload --message scripts/deploy.ts auth",
		]);
	});

	it("runs nothing on a dry run, and says what it would", async () => {
		const { io, lines } = harness({}, () => true);
		let ran = 0;
		io.wrangler = async () => ({ code: 0, out: String(++ran) });
		expect(await deploy(EDGE, { ...OPTIONS, dryRun: true }, io)).toBe(0);
		expect(ran).toBe(0);
		expect(lines).toContain("$ wrangler versions upload --message scripts/deploy.ts edge-self");
	});
});

describe("the quick checks", () => {
	/** A deployment's Worker, as far as the checks ask it, answering as `version`. */
	function worker(version: string, health: { status: number } = { status: 200 }) {
		const asked: Request[] = [];
		const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			asked.push(request);
			const path = new URL(request.url).pathname;
			const authed = request.headers.get("authorization") === "Bearer read-token";
			if (path === "/v0/openapi.json") return Response.json({ openapi: "3.1.0" });
			if (path === "/v0" && !authed)
				return Response.json(
					{},
					{ status: 401, headers: { "www-authenticate": 'Bearer realm="v0"' } },
				);
			if (path === "/v0")
				return Response.json({ projects: [{ id: "default", token: "phc_site" }] });
			if (path === "/v0/mcp") return new Response(null, { status: 401 });
			if (path === "/v0/health")
				return Response.json({ status: "ok", version: { id: version } }, { status: health.status });
			if (path === "/posthog/flags/") return Response.json({ flags: {} });
			return new Response(null, { status: 404 });
		}) as typeof fetch;
		return { fetcher, asked };
	}

	it("ask the Worker's public face, and with a token what it says of itself, its version among it", async () => {
		const { fetcher, asked } = worker(NEW);
		const checks = await quickChecks({
			kind: "api",
			url: "https://w.example/",
			apiToken: "read-token",
			override: { worker: "plovent-test", version: NEW },
			fetch: fetcher,
		});
		expect(checks.every((each: Check) => each.ok)).toBe(true);
		expect(checks.map((each) => each.name)).toEqual([
			"the OpenAPI document",
			"the API asks for a token",
			"the MCP endpoint asks for a token",
			"the API answers its token",
			"the deployment's health",
			"flags, for a visitor nobody is",
		]);
		// Every request to the version named, by Cloudflare's override header.
		for (const request of asked)
			expect(request.headers.get("cloudflare-workers-version-overrides")).toBe(
				`plovent-test="${NEW}"`,
			);
		expect(overrideHeader("w", "v")).toEqual({ "cloudflare-workers-version-overrides": 'w="v"' });
	});

	it("fail where another version answered than the one asked for", async () => {
		const checks = await quickChecks({
			kind: "api",
			url: "https://w.example",
			apiToken: "read-token",
			override: { worker: "plovent-test", version: NEW },
			fetch: worker(CURRENT).fetcher,
		});
		expect(checks.find((each) => each.name === "the deployment's health")).toMatchObject({
			ok: false,
			detail: `version "${CURRENT}" answered, not ${NEW}`,
		});
	});

	it("ask the auth Worker its metadata, keys and sign-in page", async () => {
		const fetcher = (async (input: RequestInfo | URL) => {
			const path = new URL(String(input)).pathname;
			if (path === "/.well-known/oauth-authorization-server/api/auth")
				return Response.json({ issuer: "https://auth.example/api/auth" });
			if (path === "/api/auth/jwks") return Response.json({ keys: [] });
			if (path === "/sign-in") return new Response("<h1>Sign in</h1>");
			return new Response(null, { status: 404 });
		}) as typeof fetch;
		const checks = await quickChecks({ kind: "auth", url: "https://auth.example", fetch: fetcher });
		expect(checks.map((each) => [each.name, each.ok])).toEqual([
			["its OAuth metadata", true],
			["its key set", true],
			["its sign-in page", true],
		]);
	});

	it("give up once the wait has run out, with the last round", async () => {
		let clock = 0;
		let rounds = 0;
		const outcome = await untilPassing(
			async () => {
				rounds++;
				return [{ name: "x", ok: false, detail: "answered 404, not 200" }];
			},
			{ waitMs: 35_000, now: () => clock, sleep: async (ms) => void (clock += ms) },
		);
		expect(outcome.ok).toBe(false);
		expect(rounds).toBe(4);
	});
});
