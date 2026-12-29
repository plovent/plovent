import { writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { FULL_ACCESS, OAUTH_SCOPES } from "@plovent/api/scopes";
import { buildPlayer } from "./scripts/build-player.mjs";

// In workerd, on D1, as it runs: Better Auth's own endpoints, the pages, and
// the whole authorization an MCP client drives. The API the Worker asks about
// tokens is a stand-in holding a few, each with the projects it acts on, and
// its template and limits as `GET /v0` says them (API.md §3.2); and through
// its `Tokens` entrypoint, by id, whether each is still live, which a test
// changes by revoking one.
const TOKENS: Record<
	string,
	{
		id: string;
		label: string;
		scopes: string[];
		projects: string[];
		template: string;
		limited: boolean;
	}
> = {
	// ADMIN_TOKEN, as `GET /v0` says it: break-glass, refused here.
	"admin-token": {
		id: "admin",
		label: "ADMIN_TOKEN",
		scopes: ["*"],
		projects: ["*"],
		template: "admin",
		limited: false,
	},
	// A token issued on the `admin` template: everything, as the API issues it.
	"owner-token": {
		id: "tok_0e1",
		label: "owner",
		scopes: ["*"],
		projects: ["*"],
		template: "admin",
		limited: false,
	},
	// A token whose person consents once, for the count of agents they let act.
	"agent-count-token": {
		id: "tok_a01",
		label: "agent count",
		scopes: ["query:read"],
		projects: ["*"],
		template: "custom",
		limited: true,
	},
	// Tokens the tests revoke, one each, and one the API cannot answer for.
	"doomed-consent-token": {
		id: "tok_d01",
		label: "doomed at consent",
		scopes: ["query:read"],
		projects: ["*"],
		template: "custom",
		limited: true,
	},
	"doomed-issue-token": {
		id: "tok_d02",
		label: "doomed at issue",
		scopes: ["query:read"],
		projects: ["*"],
		template: "custom",
		limited: true,
	},
	"doomed-approval-token": {
		id: "tok_d03",
		label: "doomed at approval",
		scopes: ["feature_flag:write", "activity_log:read", "query:read"],
		projects: ["*"],
		template: "custom",
		limited: true,
	},
	// And those revoked once their person is in the app or watching a recording: one for each
	// place that asks again, as the first to ask takes their person with it.
	"doomed-page-token": {
		id: "tok_d04",
		label: "doomed at the app's page",
		scopes: ["query:read"],
		projects: ["*"],
		template: "custom",
		limited: true,
	},
	"doomed-read-token": {
		id: "tok_d05",
		label: "doomed at a read",
		scopes: ["query:read"],
		projects: ["*"],
		template: "custom",
		limited: true,
	},
	"doomed-watch-token": {
		id: "tok_d06",
		label: "doomed at a recording",
		scopes: ["session_recording:read"],
		projects: ["*"],
		template: "custom",
		limited: true,
	},
	"doomed-player-token": {
		id: "tok_d07",
		label: "doomed at the player",
		scopes: ["session_recording:read"],
		projects: ["*"],
		template: "custom",
		limited: true,
	},
	"unanswered-token": {
		id: "tok_5e3",
		label: "the API cannot say",
		scopes: ["query:read"],
		projects: ["*"],
		template: "custom",
		limited: true,
	},
	"reader-token": {
		id: "t-reader",
		label: "reader",
		scopes: ["query:read"],
		projects: ["site-a"],
		template: "custom",
		limited: true,
	},
	"site-admin-token": {
		id: "t-site-admin",
		label: "site admin",
		scopes: ["token:write", "query:read"],
		projects: ["site-b", "site-c"],
		template: "custom",
		limited: true,
	},
	// One that manages tokens and changes flags, and holds nothing else to give an account.
	"flag-manager-token": {
		id: "t-flag-manager",
		label: "flag manager",
		scopes: ["token:write", "feature_flag:write"],
		projects: ["*"],
		template: "custom",
		limited: true,
	},
	// Everything, limited (`"full_access": false`): by `*` alone it decides no change request.
	"held-everything-token": {
		id: "tok_1a1",
		label: "everything, held",
		scopes: ["*"],
		projects: ["*"],
		template: "admin",
		limited: true,
	},
	// A limited writer that decides by name and manages tokens: what it asks is not its person's to decide.
	"deciding-writer-token": {
		id: "tok_1a2",
		label: "deciding writer",
		scopes: [
			"feature_flag:write",
			"activity_log:read",
			"query:read",
			"change_request:write",
			"token:write",
		],
		projects: ["*"],
		template: "custom",
		limited: true,
	},
	// One with full access and both of the app's own writes, and not everything: what a cap
	// holding everything is not told by.
	"secrets-manager-token": {
		id: "t-secrets-manager",
		label: "secrets manager",
		scopes: ["query:read", "feature_flag:write", "token:write", "project:write"],
		projects: ["*"],
		template: "custom",
		limited: false,
	},
};

/** Tokens revoked since: `GET /v0` no longer knows them, nor the `Tokens` entrypoint. */
const REVOKED = new Set<string>();

/**
 * The deployment's `Tokens` entrypoint (API.md §9): `GET /<id>`, a token's
 * grants while it is live, else 404. And the tests' own lever, which the
 * Worker never calls: `POST /_test/revoke/<id>`, as `DELETE /v0/tokens/{id}`.
 */
async function tokensStandIn(request: Request): Promise<Response> {
	const path = new URL(request.url).pathname;
	if (request.method === "POST" && path.startsWith("/_test/revoke/")) {
		REVOKED.add(path.slice("/_test/revoke/".length));
		return new Response(null, { status: 204 });
	}
	const id = decodeURIComponent(path.slice(1));
	if (id === "tok_5e3") return new Response("the token object is down", { status: 500 });
	const found = Object.values(TOKENS).find((token) => token.id === id && token.id !== "admin");
	if (!found || REVOKED.has(id)) return Response.json({ error: "no such token" }, { status: 404 });
	const { template: _, ...token } = found;
	return Response.json(token);
}

/** A token's claims, unverified: the stand-in reads what the test then verifies. */
function claimsOf(request: Request): Record<string, unknown> | null {
	const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
	const payload = token.split(".")[1];
	if (!payload) return null;
	try {
		return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<
			string,
			unknown
		>;
	} catch {
		return null;
	}
}

/**
 * The MCP endpoint's protected resource metadata (RFC 9728), as the
 * deployment's Worker publishes it where `PRODUCTS` parks surveys and offers
 * early access features: every scope OAuth offers but surveys' (API.md §9).
 */
const SUPPORTED = [...OAUTH_SCOPES, FULL_ACCESS, "offline_access"].filter(
	(scope) => !scope.startsWith("survey:"),
);

/** Each change request the stand-in keeps, by id, and the write scope deciding it needs. */
const REQUESTS: Record<number, { needs: string; request: Record<string, unknown> }> = {
	21: {
		needs: "survey:write",
		request: {
			scope: "FeatureFlag",
			item_id: "4",
			item_key: "survey-targeting-0123456789",
			operation: "launchSurvey",
			method: "POST",
			path: "/v0/surveys/0199b2c8-0000-7000-8000-000000000001/launch",
			body: {},
			links: { owner: "survey/0199b2c8-0000-7000-8000-000000000001" },
			refused: {
				code: "agent_unmeasured",
				detail: "This change launches the survey Pulse to everyone it is shown to.",
			},
		},
	},
	22: {
		needs: "early_access_feature:write",
		request: {
			scope: "FeatureFlag",
			item_id: "5",
			item_key: "turbo",
			operation: "updateFeature",
			method: "PATCH",
			path: "/v0/early_access_features/0199b2c8-0000-7000-8000-000000000002",
			body: { stage: "beta" },
			links: { owner: "early_access_feature/0199b2c8-0000-7000-8000-000000000002" },
			refused: {
				code: "agent_unmeasured",
				detail: "This change gives the early access feature Turbo to whoever opted in to it.",
			},
		},
	},
	23: {
		needs: "cohort:write",
		request: {
			scope: "Cohort",
			item_id: "9",
			item_key: "Ada's",
			operation: "updateCohort",
			method: "PATCH",
			path: "/v0/cohorts/9",
			body: { filters: {} },
			links: {},
			refused: {
				code: "agent_cohort_read",
				detail:
					"Changing the conditions of the cohort Ada's changes whom the running flag beta reaches.",
			},
		},
	},
	24: {
		needs: "survey:write",
		request: {
			scope: "FeatureFlag",
			item_id: null,
			item_key: "Pulse",
			operation: "createSurvey",
			method: "POST",
			path: "/v0/surveys",
			body: { name: "Pulse" },
			links: {},
			refused: {
				code: "agent_unmeasured",
				detail: "This change launches the survey Pulse to everyone it is shown to.",
			},
		},
	},
	25: {
		needs: "llm_skill:write",
		request: {
			scope: "Skill",
			item_id: null,
			item_key: "our-events",
			operation: "createSkill",
			method: "POST",
			path: "/v0/skills",
			body: { name: "our-events", description: "What our events mean", body: "# Events" },
			links: {},
			refused: {
				code: "agent_skill_review",
				detail:
					"A project skill is guidance every later agent reads, so a limited credential's write to one is made only once a person with full access approves it, as a change request where the project has approvals on.",
			},
		},
	},
	26: {
		needs: "hog_function:write",
		request: {
			scope: "Destination",
			item_id: null,
			item_key: "Orders hook",
			operation: "createHogFunction",
			method: "POST",
			path: "/v0/hog_functions",
			body: {
				name: "Orders hook",
				template_id: "template-webhook",
				inputs: {
					url: { value: "https://hooks.example/orders/s3cret-path" },
					cc: { value: "Ops@Example.com" },
				},
			},
			links: {},
			refused: {
				code: "agent_destination_review",
				detail: "A destination sends the project's data out.",
			},
		},
	},
	27: {
		needs: "alert:write",
		request: {
			scope: "Destination",
			item_id: null,
			item_key: 'for the alert "Sign-ups dropped" (0199b2c8-0000-7000-8000-000000000027)',
			operation: "createAlertDestination",
			method: "POST",
			path: "/v0/alerts/0199b2c8-0000-7000-8000-000000000027/destinations",
			body: { type: "discord", webhook_url: "https://discord.com/api/webhooks/1/secret" },
			links: {},
			needs: ["alert:write", "hog_function:write", "query:read", "sql:read"],
			refused: {
				code: "agent_destination_review",
				detail: "A destination sends the project's data out.",
			},
		},
	},
	// A dashboard a person made, its share link opened by a limited credential (§5.47).
	29: {
		needs: "dashboard:write",
		request: {
			scope: "Dashboard",
			item_id: "7",
			item_key: "Weekly",
			operation: "updateDashboardSharing",
			method: "PATCH",
			path: "/v0/dashboards/7/sharing",
			body: { enabled: true },
			links: {},
			needs: ["dashboard:write", "query:read"],
			refused: {
				code: "agent_share_review",
				detail: "A share link shows the insight or dashboard to anyone who has it.",
			},
		},
	},
};

/** The API's change requests, as far as the approval page asks them. */
async function approvalsStandIn(request: Request, path: string): Promise<Response> {
	const claims = claimsOf(request);
	if (claims?.purpose !== "approval" || claims.aud !== "https://mcp.test/v0/approvals") {
		return Response.json({ detail: "not the approval page's token" }, { status: 401 });
	}
	const received = {
		token: request.headers.get("authorization")?.replace(/^Bearer /, ""),
		project: request.headers.get("x-plovent-project"),
		method: request.method,
		path,
		body: request.method === "POST" ? await request.text() : null,
	};
	const id = Number(path.split("/")[3]);
	const kept = REQUESTS[id];
	if (request.method === "POST") {
		// Deciding needs the write scope of what the request changes, as the API checks it.
		const held = String(claims.scope ?? "").split(" ");
		const needs = kept?.needs ?? "feature_flag:write";
		// Or the approver's own scope, which decides any request (§5.45).
		if (kept && !held.includes(needs) && !held.includes("change_request:write")) {
			return Response.json(
				{
					type: "permission_denied",
					code: "permission_denied",
					detail: `this needs \`${needs}\``,
					received,
				},
				{ status: 403 },
			);
		}
		return Response.json({ applied: path.endsWith("/approve"), received });
	}
	if (id === 404)
		return Response.json({ detail: "there is no change request 404" }, { status: 404 });
	if (kept) {
		return Response.json({
			id,
			status: "pending",
			principal: { id: "oauth:u1", label: "OAuth, claude.ai" },
			client: "claude-code 2.4",
			reason: null,
			expires_at: "2026-10-09T12:00:00.000Z",
			decided_by: null,
			...kept.request,
		});
	}
	return Response.json({
		id,
		status: id === 8 ? "applied" : "pending",
		scope: "FeatureFlag",
		item_key: "new-checkout",
		operation: "setFlagRollout",
		method: "POST",
		path: "/v0/flags/new-checkout/rollout",
		body: { rollout_percentage: 25 },
		reason: "<script>alert('the agent')</script> the error rate held",
		refused: { code: "agent_ladder", detail: "An agent widens the flag one rung at a time." },
		principal: { id: "oauth:u1", label: "OAuth, claude.ai" },
		client: "claude-code 2.4",
		expires_at: "2026-10-09T12:00:00.000Z",
		decided_by: id === 8 ? { label: "Ada" } : null,
		preview: {
			available: true,
			answer: {
				dry_run: true,
				exposure: "increase",
				changes: [{ field: "filters", before: { rollout: 1 }, after: { rollout: 25 } }],
				reach: { before: 12, after: 300, total: 1200, method: "persons matching each rule" },
			},
		},
		// What the page was asked with: the stand-in's echo, for the tests.
		received_project: received.project,
		// Its evidence and comments: request 9's whole, 10's held from its reader as theirs.
		...(id === 9 || id === 10
			? {
					preview: { available: false, detail: "this call answers no dry run" },
					evidence: {
						rationale: "the error rate held",
						diff: {
							against: "current",
							changes: [{ path: "/rollout_percentage", op: "change", before: 1, after: 25 }],
							truncated: false,
						},
						checks: [
							{
								id: "agent_policy.agent_ladder",
								name: "Agent policy",
								status: "fail",
								detail: "<b>one rung</b> at a time",
								source: "plovent",
							},
							{
								id: "tests",
								name: "Unit tests",
								status: "pass",
								detail: null,
								source: "requester",
							},
						],
						screenshots: [
							{
								viewport: "mobile",
								arm: "variant",
								variant: "test",
								key: null,
								url: "https://shots.test/v.png",
								alt: null,
							},
							{
								viewport: "desktop",
								arm: "control",
								variant: null,
								key: null,
								url: "javascript:alert(1)",
								alt: null,
							},
						],
						cites: ["insight:abc"],
						requested_by: {
							id: "oauth:u1",
							label: "OAuth, claude.ai",
							template: "agent",
							limited: true,
							via: "mcp",
							client: "claude-code 2.4",
						},
						previews: [
							{
								flag: "new-checkout",
								variant: "test",
								url: "https://site.test/?__plovent_preview=pv1.x",
								expires_at: "2026-10-09T12:00:00.000Z",
							},
						],
						generated: false,
					},
					comments: [
						{
							id: 1,
							at: "2026-10-08T12:00:00.000Z",
							by: { id: "tok_g", label: "Grace" },
							text: "<i>why</i> 25?",
						},
					],
					may_decide: id === 9,
					may_decide_detail:
						id === 9
							? null
							: "Change request 10 was asked by this credential (Ada): another approver decides it.",
				}
			: {}),
	});
}

/**
 * The API, as the app asks it (`src/app.ts`, and its changes, `src/changes.ts`): its own tokens alone, and what
 * the call carried, echoed for the tests; a question of kind `busy`, the API
 * busy, as it says so.
 */
async function appStandIn(request: Request, url: URL): Promise<Response> {
	const claims = claimsOf(request);
	if (
		(claims?.purpose !== "app" && claims?.purpose !== "app_change") ||
		claims.aud !== "https://mcp.test/v0"
	) {
		return Response.json({ detail: "not the app's token" }, { status: 401 });
	}
	const body = request.method === "GET" ? null : await request.text();
	if (body?.includes('"slack_code"')) {
		if (
			url.pathname !== "/v0/alerts/0193a0a0-0000-7000-8000-000000000001/destinations" ||
			request.headers.get("x-plovent-project") !== "shop" ||
			JSON.parse(body).slack_code !== "approved"
		)
			return new Response(null, { status: 400 });
		return Response.json({ hog_function_ids: ["slack"] }, { status: 201 });
	}
	if (body?.includes('"busy"')) {
		return Response.json({ detail: "busy" }, { status: 503, headers: { "retry-after": "2" } });
	}
	return Response.json(
		{
			received: {
				token: request.headers.get("authorization")?.replace(/^Bearer /, ""),
				project: request.headers.get("x-plovent-project"),
				type: request.headers.get("content-type"),
				method: request.method,
				path: `${url.pathname}${url.search}`,
				body,
			},
		},
		{ headers: { "set-cookie": "api=1" } },
	);
}

/**
 * The API, as the app's proxy secrets ask it (`src/proxy-secrets.ts`): their
 * own token alone, for `/v0/tokens`; what the call carried, echoed for the
 * tests, and a revocation answered as the API does, 204 with no body.
 */
async function proxySecretsStandIn(request: Request, url: URL): Promise<Response> {
	const claims = claimsOf(request);
	if (claims?.purpose !== "proxy_secrets" || claims.aud !== "https://mcp.test/v0/tokens") {
		return Response.json({ detail: "not the proxy secrets' token" }, { status: 401 });
	}
	if (request.method === "DELETE") return new Response(null, { status: 204 });
	const body = request.method === "POST" ? await request.text() : null;
	return Response.json(
		{
			received: {
				token: request.headers.get("authorization")?.replace(/^Bearer /, ""),
				project: request.headers.get("x-plovent-project"),
				type: request.headers.get("content-type"),
				method: request.method,
				path: `${url.pathname}${url.search}`,
				body,
			},
		},
		{ status: request.method === "POST" ? 201 : 200, headers: { "set-cookie": "api=1" } },
	);
}

/** What the recordings stand-in was asked, for the tests to read back (`/__recordings_received`). */
const RECORDINGS_RECEIVED: Array<Record<string, unknown>> = [];

/** The stand-in's recordings: one with a summary, one whose rows have not landed, one from a phone. */
const RECORDINGS = {
	known: "0199b2c8-0000-7000-8000-00000000aaaa",
	unlisted: "0199b2c8-0000-7000-8000-00000000bbbb",
	mobile: "0199b2c8-0000-7000-8000-00000000cccc",
} as const;
const AT = Date.parse("2026-10-16T09:12:05.000Z");

/** A small recording's two blocks, each gzip of its lines behind its length: the API's `decompress=false`. */
function framedRecording(): Uint8Array {
	const lines = (events: unknown[]) =>
		gzipSync(events.map((event) => `${JSON.stringify(["w1", event])}\n`).join(""));
	const blocks = [
		lines([
			{ type: 4, timestamp: AT, data: { href: "https://shop.example/", width: 800, height: 600 } },
			{
				type: 2,
				timestamp: AT + 1,
				data: {
					node: {
						type: 0,
						id: 1,
						childNodes: [
							{
								type: 2,
								id: 2,
								tagName: "html",
								attributes: {},
								childNodes: [{ type: 2, id: 3, tagName: "body", attributes: {}, childNodes: [] }],
							},
						],
					},
					initialOffset: { top: 0, left: 0 },
				},
			},
		]),
		lines([{ type: 3, timestamp: AT + 4000, data: { source: 2, type: 2, id: 3, x: 5, y: 5 } }]),
	];
	const out: number[] = [];
	for (const block of blocks) {
		out.push(
			(block.length >>> 24) & 0xff,
			(block.length >>> 16) & 0xff,
			(block.length >>> 8) & 0xff,
		);
		out.push(block.length & 0xff, ...block);
	}
	return new Uint8Array(out);
}

/** The API's recordings, as far as the recordings pages ask them (API.md §5.8). */
async function recordingsStandIn(request: Request, url: URL): Promise<Response> {
	const claims = claimsOf(request);
	const project = request.headers.get("x-plovent-project");
	RECORDINGS_RECEIVED.push({
		token: request.headers.get("authorization")?.replace(/^Bearer /, ""),
		project,
		method: request.method,
		path: `${url.pathname}${url.search}`,
		body: request.method === "POST" ? await request.json() : null,
	});
	if (claims?.purpose !== "recordings" || claims.aud !== "https://mcp.test/v0/recordings") {
		return Response.json({ detail: "not the recordings pages' token" }, { status: 401 });
	}
	// As the API checks a caller: the scope, then the project.
	if (
		!String(claims.scope ?? "")
			.split(" ")
			.includes("session_recording:read")
	) {
		return Response.json({ detail: "this needs `session_recording:read`" }, { status: 403 });
	}
	const projects = claims.projects;
	if (
		Array.isArray(projects) &&
		project &&
		!projects.includes(project) &&
		!projects.includes("*")
	) {
		return Response.json({ detail: `this token does not act on ${project}` }, { status: 403 });
	}
	if (url.pathname === "/v0/query") {
		return Response.json({
			kind: "recordings",
			results: {
				recordings: [
					{
						id: RECORDINGS.known,
						start_time: "2026-10-16T09:12:05.000Z",
						recording_duration: 192,
						console_error_count: 3,
						start_url: "https://shop.example/<b>checkout</b>",
						ongoing: false,
					},
					{
						id: RECORDINGS.unlisted,
						start_time: "2026-10-16T08:00:00.000Z",
						recording_duration: 45,
						console_error_count: 0,
						start_url: null,
						ongoing: true,
					},
				],
				next_cursor: "cursor-2",
			},
			meta: {},
		});
	}
	const [, , , id, what] = url.pathname.split("/");
	if (!Object.values(RECORDINGS).includes(id as never)) {
		return Response.json({ detail: "Recording not found" }, { status: 404 });
	}
	if (what === undefined) {
		if (id === RECORDINGS.unlisted) {
			return Response.json({ detail: "Recording not found" }, { status: 404 });
		}
		return Response.json({
			recording: {
				id,
				start_time: "2026-10-16T09:12:05.000Z",
				recording_duration: 4,
				click_count: 1,
				console_error_count: 2,
				start_url: "https://shop.example/<script>",
				snapshot_source: id === RECORDINGS.mobile ? "mobile" : "web",
				ongoing: false,
			},
		});
	}
	if (what === "timeline") {
		return id === RECORDINGS.known
			? Response.json({
					timeline: [{ timestamp: "2026-10-16T09:12:09.000Z", kind: "click", label: "Buy" }],
				})
			: Response.json({ detail: "Not found." }, { status: 404 });
	}
	if (what === "cloudflare") {
		return id === RECORDINGS.known
			? Response.json({
					"session.id": id,
					requests: [],
					traces:
						"https://dash.cloudflare.com/0123456789abcdef0123456789abcdef/observability/traces",
				})
			: Response.json({ detail: "Recording not found" }, { status: 404 });
	}
	if (url.searchParams.get("source") === "blob_v2") {
		return new Response(framedRecording(), {
			headers: {
				"content-type": "application/octet-stream",
				"cache-control": "private, max-age=3600",
			},
		});
	}
	return Response.json({
		sources: [
			{
				source: "blob_v2",
				blob_key: "0",
				start_timestamp: new Date(AT).toISOString(),
				end_timestamp: new Date(AT + 1).toISOString(),
			},
			{
				source: "blob_v2",
				blob_key: "1",
				start_timestamp: new Date(AT + 4000).toISOString(),
				end_timestamp: new Date(AT + 4000).toISOString(),
			},
		],
	});
}

// The player's script and styles, built before workerd serves them as the Worker's assets; and
// the app's page, as Vite builds it, its meta tags for the Worker to fill (the app itself is
// built by `scripts/build.mjs`, for wrangler, not for the tests).
const PUBLIC = await buildPlayer();
writeFileSync(
	`${PUBLIC}/index.html`,
	`<!doctype html><html><head><meta name="plovent-api" content="" /><meta name="plovent-deployment" content="" /><meta name="plovent-sign-in" content="" /><meta name="plovent-account" content="" /><meta name="plovent-changes" content="" /><script type="module" src="/_app/index.js"></script></head><body><div id="app"></div></body></html>`,
);

export default defineConfig(async () => ({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./test/wrangler.jsonc" },
			miniflare: {
				bindings: {
					AUTH_URL: "https://auth.test",
					SLACK_CLIENT_ID: "configured-client",
					MCP_RESOURCE: "https://mcp.test/mcp",
					BETTER_AUTH_SECRET: "test-secret-that-is-at-least-32-bytes-long",
					ALLOW_DYNAMIC_REGISTRATION: "true",
					TEST_MIGRATIONS: await readD1Migrations(
						new URL("./migrations", import.meta.url).pathname,
					),
				},
				serviceBindings: {
					TOKENS: tokensStandIn,
					API: async (request: Request) => {
						// The approval page's calls (API.md §5.45): answered as the API would a
						// change request, once the token reads as the page's own; what it was
						// sent, echoed, for the tests to check the token itself.
						const path = new URL(request.url).pathname;
						// The app's calls (`src/app.ts`), by their token.
						if (claimsOf(request)?.purpose === "app")
							return appStandIn(request, new URL(request.url));
						// The app's changes (`src/changes.ts`), by theirs: echoed as its calls are.
						if (claimsOf(request)?.purpose === "app_change")
							return appStandIn(request, new URL(request.url));
						// The app's proxy secrets (`src/proxy-secrets.ts`), by theirs.
						if (claimsOf(request)?.purpose === "proxy_secrets")
							return proxySecretsStandIn(request, new URL(request.url));
						if (path.startsWith("/v0/approvals/")) return approvalsStandIn(request, path);
						// The recordings pages' calls (API.md §9), and what they sent, read back.
						if (path === "/__recordings_received") {
							return Response.json(RECORDINGS_RECEIVED.splice(0));
						}
						if (path.startsWith("/v0/recordings/") || path === "/v0/query") {
							return recordingsStandIn(request, new URL(request.url));
						}
						// The MCP endpoint's metadata, which the consent page reads parked products from.
						if (path === "/.well-known/oauth-protected-resource/mcp") {
							return Response.json({
								resource: "https://mcp.test/mcp",
								scopes_supported: SUPPORTED,
							});
						}
						// Otherwise only where the deployment's Worker answers what a token is: `GET /v0`.
						if (new URL(request.url).pathname !== "/v0") return new Response(null, { status: 404 });
						const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
						const found = TOKENS[token];
						return found && !REVOKED.has(found.id)
							? Response.json({
									// The project a request acts on naming none, as the API picks it:
									// the default, `default` here, if the token reaches it, else its first.
									project: {
										id:
											found.projects.includes("*") || found.projects.includes("default")
												? "default"
												: found.projects[0],
									},
									token: found,
								})
							: Response.json({ code: "unauthorized" }, { status: 401 });
					},
				},
			},
		}),
	],
	// The player's tests run here too, in workerd, where the Worker's do.
	test: { name: "auth", include: ["src/**/*.test.ts", "player/**/*.test.ts"], testTimeout: 30_000 },
}));
