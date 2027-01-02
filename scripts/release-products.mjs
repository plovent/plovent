/**
 * Exercise the actual Worker upload before a release is marked latest.
 * Use Wrangler's own Miniflare version. Every object, queue, workflow and bucket
 * is local. Stripe and catalog calls use fixtures. Basin uses empty fixtures
 * unless the release E2E runner supplies a test bucket.
 * Non-empty answers and delivery retries are covered by the API and engine tests.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { filled } from "../apps/site/src/features/start/installer/release.ts";
import { PRODUCTS } from "../packages/schema/src/products.ts";

const fromRoot = createRequire(import.meta.url);
const wrangler = createRequire(fromRoot.resolve("wrangler/package.json"));
const { Miniflare, convertV4MiniflareOptions } = wrangler("miniflare");

async function fixtureResponse(req) {
	const u = new URL(req.url);
	if (u.hostname === "catalog.cloudflarestorage.com" && u.pathname.endsWith("/v1/config"))
		return Response.json({ overrides: { prefix: "p" } });
	if (u.hostname === "catalog.cloudflarestorage.com")
		return Response.json({
			metadata: {
				"current-snapshot-id": -1,
				snapshots: [],
				schemas: [],
				location: "s3://local-bucket/test",
			},
		});
	if (u.hostname === "api.sql.cloudflarestorage.com" && u.pathname.includes("/r2-sql/query/")) {
		const sql = (await req.json()).query;
		if (!/SELECT/iu.test(sql)) throw new Error("unrecognized query");
		return Response.json({
			result: {
				schema: [{ name: "event", descriptor: { type: { name: "utf8" } } }],
				rows: [],
				metrics: { bytes_scanned: 0, files_scanned: 0 },
			},
			success: true,
		});
	}
	if (u.hostname === "api.stripe.com" && req.method === "GET")
		return Response.json({ object: "list", data: [], has_more: false });
	return new Response("offline", { status: 503 });
}

export async function checkReleaseProducts(
	release,
	dir,
	{ basin, checkForm, checkDashboard, webhook } = {},
) {
	const m = release.edge.metadata;
	const raw = Object.groupBy(m.bindings, (b) => b.type);
	for (const table of release.tables) {
		assert(
			raw.pipelines.some(
				(b) => b.name === table.binding && b.stream === `{{stream:${table.binding}}}`,
			),
			table.binding,
		);
	}
	for (const name of ["PERSON_DISTINCT_IDS", "REVENUE_EVENTS"])
		assert(
			release.tables.some((t) => t.binding === name),
			name,
		);
	const bindings = filled(
		Object.fromEntries(
			[...raw.plain_text, ...raw.json].map((b) => [b.name, b.type === "json" ? b.json : b.text]),
		),
		{
			projectToken: "phc_local_release",
			name: "local",
			account: "a".repeat(32),
			subdomain: "example",
			datasetPrefix: "local",
			bucket: "local-bucket",
			url: "https://app.test",
		},
	);
	Object.assign(bindings, {
		ADMIN_TOKEN: "release-test-token",
		R2_SQL_TOKEN: "fake",
		R2_CATALOG_TOKEN: "fake",
		ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
	});
	const modules = release.edge.modules
		.filter((f) => f.type !== "application/source-map")
		.map((f) => ({
			type: {
				"application/javascript+module": "ESModule",
				"application/wasm": "CompiledWasm",
				"text/plain": "Text",
			}[f.type],
			path: join(dir, "edge/modules", f.name),
			contents: readFileSync(join(dir, f.key)),
		}));
	const mf = new Miniflare(
		convertV4MiniflareOptions({
			workers: [
				{
					name: "local",
					modules,
					modulesRoot: join(dir, "edge/modules"),
					compatibilityDate: m.compatibility_date,
					compatibilityFlags: m.compatibility_flags,
					bindings,
					durableObjects: Object.fromEntries(
						raw.durable_object_namespace.map((b) => [
							b.name,
							{ className: b.class_name, useSQLite: true },
						]),
					),
					r2Buckets: raw.r2_bucket.map((b) => b.name),
					queueProducers: Object.fromEntries(raw.queue.map((b) => [b.name, b.name.toLowerCase()])),
					workflows: Object.fromEntries(
						raw.workflow.map((b) => [
							b.name,
							{ name: b.name.toLowerCase(), className: b.class_name },
						]),
					),
					outboundService: async (request) => {
						if (webhook && request.url === "https://hooks.example/errors") return webhook(request);
						if (basin && new URL(request.url).hostname === "api.sql.cloudflarestorage.com") {
							const answer = await basin((await request.json()).query);
							return new Response(answer.text, {
								status: answer.ok ? 200 : 502,
								headers: { "content-type": "application/json" },
							});
						}
						return fixtureResponse(request);
					},
				},
				{
					name: "site",
					compatibilityDate: m.compatibility_date,
					modules: true,
					script: "export default {fetch(request,env){return env.PLOVENT.fetch(request)}}",
					serviceBindings: { PLOVENT: { name: "local", entrypoint: "Site" } },
					outboundService: fixtureResponse,
				},
			],
		}),
	);
	async function call(p, body, method = body ? "POST" : "GET") {
		const r = await mf.dispatchFetch("https://app.test" + p, {
			method,
			headers: {
				authorization: "Bearer " + bindings.ADMIN_TOKEN,
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
		});
		const text = await r.text();
		if (!r.ok) throw new Error(p + " " + r.status + " " + text.slice(0, 210));
		return JSON.parse(text);
	}
	try {
		const first = await mf.dispatchFetch("https://app.test/posthog/batch/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				api_key: bindings.PROJECT_TOKEN,
				batch: [
					{ event: "installation_test", distinct_id: "test-visitor", properties: { fresh: true } },
				],
			}),
		});
		assert(
			first.ok,
			"First event rejected: " + first.status + " " + (await first.text()).slice(0, 160),
		);
		console.log("Fresh Worker accepted first event");
		const info = await call("/v0");
		assert.deepEqual(info.parked, []);
		for (const product of PRODUCTS) assert.equal(info.features[product], true, product);
		const site = await mf.getWorker("site");
		const layout = (name) => ({
			blocks: [{ type: "email", name, label: "Email", required: true }],
		});
		await call("/v0/forms", { id: "contact", name: "Contact", layout: layout("email") });
		await call("/v0/forms/contact", { layout: layout("work_email") }, "PATCH");
		const submit = async (fields) => {
			const response = await site.fetch("https://app.test/posthog/form", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					api_key: bindings.PROJECT_TOKEN,
					form: "contact",
					id: crypto.randomUUID(),
					agent: false,
					fields,
					checks: { honeypot: false, turnstile: "unchecked" },
					visitor: { address: "203.0.113.9", country: "DE" },
					page: {},
				}),
			});
			return { status: response.status, body: await response.json() };
		};
		if (webhook) {
			const destination = await call("/v0/error_tracking/destinations", {
				type: "webhook",
				webhook_url: "https://hooks.example/errors",
			});
			const test = await call(`/v0/error_tracking/destinations/${destination.id}/test`, {}, "POST");
			assert.equal(test.status, "success", JSON.stringify(test.errors));
		}
		if (checkForm) await checkForm(site, call, bindings.PROJECT_TOKEN, layout);
		const old = await submit({ email: "test@example.com" });
		assert.equal(old.status, 400);
		assert.equal(old.body.code, "form_changed");
		assert.equal((await submit({ work_email: "invalid" })).status, 400);
		const accepted = await submit({ work_email: "test@example.com" });
		assert.equal(accepted.body.status, "accepted");
		assert.deepEqual((await call("/v0/forms/submissions/" + accepted.body.id)).values, {
			work_email: "test@example.com",
		});
		console.log("stale and invalid submissions rejected, current answers recovered from storage");
		const survey = await call("/v0/surveys", {
			name: "Quality",
			type: "popover",
			questions: [{ type: "open", question: "How was checkout?" }],
		});
		await call("/v0/surveys/" + survey.id, { start_date: "2026-01-01T00:00:00Z" }, "PATCH");
		const feature = await call("/v0/early_access_features", { name: "New", stage: "beta" });
		for (const [route, key, id] of [
			["surveys", "surveys", survey.id],
			["early_access_features", "earlyAccessFeatures", feature.id],
		]) {
			const result = await call("/posthog/api/" + route + "/?token=phc_local_release");
			assert(result[key].some((x) => x.id === id));
			console.log(route, "published to SDK");
		}
		const book = await call("/v0/notebooks", { markdown: "# Test" });
		assert.equal((await call("/v0/notebooks/" + book.short_id)).markdown, "# Test");
		console.log("notebook saved and read");
		await call("/v0/prompts", { name: "sample", prompt: "Welcome" });
		assert.equal(
			(
				await call(
					"/posthog/api/environments/@current/llm_prompts/name/sample/?token=phc_local_release",
				)
			).prompt,
			"Welcome",
		);
		console.log("prompt published to SDK");
		const rule = await call("/v0/evaluations", {
			name: "Check",
			evaluation_type: "hog",
			evaluation_config: { source: "return true" },
			output_type: "boolean",
		});
		assert.equal((await call("/v0/evaluations/" + rule.id)).name, "Check");
		console.log("evaluation created and read");
		const now = Date.now();
		const window = {
			from: new Date(now - 86_400_000).toISOString(),
			to: new Date(now - 600_000).toISOString(),
		};
		const query = {
			kind: "sql",
			query: "select event as event from events LIMIT 100",
			window,
		};
		const view = await call("/v0/warehouse_saved_queries", { name: "visits", query });
		assert.equal((await call("/v0/warehouse_saved_queries/" + view.id)).name, "visits");
		console.log("SQL model saved and read");
		const question = {
			kind: "trend",
			series: [{ event: "$pageview" }],
			window,
			filter_test_accounts: false,
		};
		const insight = await call("/v0/insights", { name: "Pageviews", question });
		const sub = await call("/v0/subscriptions", {
			insight: insight.short_id,
			frequency: "daily",
			interval: 1,
			start_date: "2026-10-01T09:00:00Z",
			send_test_now: false,
		});
		assert.equal((await call("/v0/subscriptions/" + sub.id)).frequency, "daily");
		console.log("subscription scheduled");
		await call("/v0/endpoints", { name: "pageviews", query: question });
		assert((await call("/v0/endpoints/pageviews/run", {})).answer.results);
		console.log("saved endpoint executed");
		const traces = await call("/v0/query", { kind: "ai_traces", window: { from: "-7d" } });
		assert(Array.isArray(traces.results.traces));
		if (!basin) assert.deepEqual(traces.results.traces, []);
		console.log("trace query completed");
		if (basin) {
			const direct = await basin(
				`SELECT count(*) AS n FROM plovent.events WHERE project_id = 'default' AND timestamp >= TIMESTAMP '${window.from.slice(0, 23).replace("T", " ")}' AND timestamp < TIMESTAMP '${window.to.slice(0, 23).replace("T", " ")}'`,
			);
			assert(direct.ok, "Basin count failed");
			const count = Number(direct.rows[0]?.n);
			assert(count > 0, "no live events in the last day");
			const sql = { kind: "sql", query: "SELECT count(*) AS n FROM events", window };
			await call("/v0/endpoints", { name: "event_count", query: sql });
			const result = await call("/v0/endpoints/event_count/run", {});
			assert.equal(Number(result.answer.results.rows[0][0]), count);
			console.log("saved SQL endpoint matched live Basin count", count);
		}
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
		if (!checkDashboard) await call("/v0/batch_exports/" + job.id + "/pause", undefined, "POST");
		await call(
			"/v0/project/settings",
			{
				base_currency: "USD",
				revenue_analytics: {
					events: [{ event: "purchase", revenue_property: "revenue", currency: { static: "USD" } }],
				},
			},
			"PATCH",
		);
		const settings = await call("/v0/project/settings");
		assert(JSON.stringify(settings).includes("purchase"));
		console.log("revenue tracking saved");
		const source = await call("/v0/external_data_sources", {
			source_type: "Stripe",
			created_via: "web",
			payload: {
				auth_method: { selection: "api_key", stripe_secret_key: "sk_test_workflow" },
				schemas: [{ name: "Customer", should_sync: false, sync_type: "full_refresh" }],
			},
		});
		const read = await call("/v0/external_data_sources/" + source.id);
		assert.equal(read.source_type, "Stripe");
		assert(!JSON.stringify(read).includes("sk_test_workflow"));
		console.log("Stripe source saved with credential redacted");
		// This source has no synced tables. Use event revenue until the first rates refresh.
		await call(
			"/v0/external_data_sources/" + source.id + "/revenue_analytics_config",
			{ enabled: false },
			"PATCH",
		);
		if (checkDashboard)
			await checkDashboard((path, init) =>
				mf.dispatchFetch("https://app.test" + path, {
					...init,
					headers: { ...init.headers, authorization: "Bearer " + bindings.ADMIN_TOKEN },
				}),
			);
		assert.equal((await call("/v0/batch_exports/" + job.id)).paused, true);
		console.log("batch export scheduled and paused");
	} finally {
		await mf.dispose();
	}
}
