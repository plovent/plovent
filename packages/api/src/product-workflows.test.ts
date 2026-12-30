// Requests cross the real Worker API, SQLite Durable Object RPC and encryption
// boundaries. No outbound credentials, deliveries or Cloudflare account needed.
import { env } from "cloudflare:workers";
import { objectBatchExports } from "@plovent/batch-exports";
import { objectFlagStore } from "@plovent/flags";
import { objectLibrary } from "@plovent/library";
import { PRODUCTS } from "@plovent/schema";
import { secretBox } from "@plovent/secrets";
import { objectWarehouse } from "@plovent/warehouse";
import { expect, it } from "vitest";
import { handleApi, type ApiOptions } from "./api.ts";
import { objectTokenStore } from "./tokens.ts";

async function project() {
	const id = "products-" + crypto.randomUUID();
	const box = await secretBox(btoa("x".repeat(32)));
	const offline = async () => {
		throw new Error("unexpected external request");
	};
	const options: ApiOptions = {
		products: new Set(PRODUCTS),
		tokens: objectTokenStore(env.TOKENS),
		flags: objectFlagStore(env.FLAGS, id),
		library: objectLibrary(env.LIBRARY, id),
		engine: { run: async () => ({ rows: [] }) },
		warehouse: {
			store: objectWarehouse(env.WAREHOUSE, id),
			box,
			validate: async () => ({ ok: true }),
		},
		batchExports: { store: objectBatchExports(env.BATCH_EXPORTS, id), box, fetch: offline },
		evaluations: { box, transport: { fetch: offline, now: Date.now }, queued: true, dailyRuns: 10 },
		subscriptions: { deliveries: { create: offline } },
	};
	return async (path: string, body?: unknown, method = body ? "POST" : "GET") => {
		const response = await handleApi(
			new Request("https://example.test" + path, {
				method,
				headers: {
					authorization: "Bearer product-workflow-admin",
					"content-type": "application/json",
				},
				body: JSON.stringify(body),
			}),
			{ ADMIN_TOKEN: "product-workflow-admin", PROJECT_ID: id, PROJECT_TOKEN: "phc_workflow" },
			options,
		);
		if (!response) throw new Error(path);
		const text = await response.text();
		expect(response.ok, path + " " + text).toBe(true);
		return JSON.parse(text) as Record<string, unknown>;
	};
}
it("offers all configured products to a project", async () => {
	const call = await project();
	const info = await call("/v0");
	expect(info.parked).toEqual([]);
	expect(info.features).toMatchObject(
		Object.fromEntries(PRODUCTS.map((product) => [product, true])),
	);
});
it("publishes a versioned prompt to the SDK and saves a Hog evaluator", async () => {
	const call = await project();
	await call("/v0/prompts", { name: "support", prompt: "Hello" });
	const path = "/posthog/api/environments/@current/llm_prompts/name/support/?token=phc_workflow";
	expect(await call(path)).toMatchObject({ prompt: "Hello", version: 1 });
	const rule = await call("/v0/evaluations", {
		name: "Check",
		evaluation_type: "hog",
		evaluation_config: { source: "return true" },
		output_type: "boolean",
	});
	expect(await call("/v0/evaluations/" + String(rule.id))).toMatchObject({
		name: "Check",
		evaluation_type: "hog",
	});
});
it("retrieves a saved notebook, runs an endpoint and schedules an insight", async () => {
	const call = await project();
	const page = await call("/v0/notebooks", { markdown: "# Report" });
	expect(await call("/v0/notebooks/" + String(page.short_id))).toMatchObject({
		markdown: "# Report",
	});
	const question = { kind: "trend", series: [{ event: "$pageview" }] };
	await call("/v0/endpoints", { name: "pageviews", query: question });
	expect(await call("/v0/endpoints/pageviews/run", {})).toHaveProperty("answer.results");
	const insight = await call("/v0/insights", { name: "Pageviews", question });
	const sub = await call("/v0/subscriptions", {
		insight: insight.short_id,
		frequency: "daily",
		interval: 1,
		start_date: "2026-10-01T09:00:00Z",
		send_test_now: false,
	});
	expect(await call("/v0/subscriptions/" + String(sub.id))).toMatchObject({
		insight_short_id: insight.short_id,
		frequency: "daily",
	});
});
it("persists Stripe source schemas without exposing their credentials", async () => {
	const call = await project();
	const source = await call("/v0/external_data_sources", {
		source_type: "Stripe",
		created_via: "web",
		payload: {
			auth_method: { selection: "api_key", stripe_secret_key: "sk_test_workflow" },
			schemas: [{ name: "Customer", should_sync: false, sync_type: "full_refresh" }],
		},
	});
	const read = await call("/v0/external_data_sources/" + String(source.id));
	expect(read).toMatchObject({
		source_type: "Stripe",
		schemas: [{ name: "Customer", should_sync: false }],
	});
	expect(JSON.stringify(read)).not.toContain("sk_test_workflow");
});
it("saves and pauses an export through its encrypted S3 integration", async () => {
	const call = await project();
	const integration = await call("/v0/integrations", {
		kind: "s3-compatible",
		config: {
			name: "R2",
			endpoint_url: "https://account.r2.cloudflarestorage.com",
			aws_access_key_id: "key",
			aws_secret_access_key: "secret",
		},
	});
	const job = await call("/v0/batch_exports", {
		name: "Events",
		interval: "hour",
		destination: {
			type: "S3Compatible",
			integration_id: integration.id,
			config: { bucket_name: "my-bucket", region: "auto", prefix: "events/" },
		},
	});
	const url = "/v0/batch_exports/" + String(job.id);
	await call(url + "/pause", undefined, "POST");
	expect(await call(url)).toMatchObject({ name: "Events", paused: true });
});
