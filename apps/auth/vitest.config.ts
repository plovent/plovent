import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";
import { FULL_ACCESS, OAUTH_SCOPES } from "@plovent/api/scopes";

// In workerd, on D1, as it runs: Better Auth's own endpoints, the pages, and
// the whole authorization an MCP client drives. The API the Worker asks about
// tokens is a stand-in holding three, each with the projects it acts on, and
// its template and limits as `GET /v0` says them (API.md §3.2).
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
	"admin-token": {
		id: "admin",
		label: "ADMIN_TOKEN",
		scopes: ["*"],
		projects: ["*"],
		template: "admin",
		limited: false,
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
};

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
		if (kept && !held.includes(needs)) {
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
	});
}

export default defineConfig(async () => ({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: {
				bindings: {
					AUTH_URL: "https://auth.test",
					MCP_RESOURCE: "https://mcp.test/mcp",
					BETTER_AUTH_SECRET: "test-secret-that-is-at-least-32-bytes-long",
					ALLOW_DYNAMIC_REGISTRATION: "true",
					TEST_MIGRATIONS: await readD1Migrations(
						new URL("./migrations", import.meta.url).pathname,
					),
				},
				serviceBindings: {
					API: async (request: Request) => {
						// The approval page's calls (API.md §5.45): answered as the API would a
						// change request, once the token reads as the page's own; what it was
						// sent, echoed, for the tests to check the token itself.
						const path = new URL(request.url).pathname;
						if (path.startsWith("/v0/approvals/")) return approvalsStandIn(request, path);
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
						return found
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
	test: { name: "auth", include: ["src/**/*.test.ts"], testTimeout: 30_000 },
}));
