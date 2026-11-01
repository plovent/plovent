/**
 * End-to-end: a request shaped exactly as posthog-js sends it goes in, and a
 * canonical event comes out the other side. This is the test that says whether
 * "change one host setting" is true.
 */

import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { groupCell, groupIdFor } from "@plovent/group";
import { personIdFor } from "@plovent/ingest";
import { beforeEach, describe, expect, it } from "vitest";
import { logSink, metricSink, sink, TEST_TOKEN } from "./worker.ts";
import { personCell } from "@plovent/person";

/** The overrides waiting in these distinct ids' PersonDO outboxes: no stream is bound here. */
async function overridesFor(...distinctIds: string[]) {
	const all = [];
	for (const id of distinctIds) {
		const description = await personCell(
			env.PERSON,
			"proj_test",
			await personIdFor("proj_test", id),
		).describe();
		all.push(...description.pending_overrides);
	}
	return all;
}

const HOST = "https://ingest.example.test";
/** Where an SDK is pointed: PostHog's protocol, under its prefix. */
const ORIGIN = `${HOST}/posthog`;

async function gzip(text: string): Promise<Uint8Array> {
	const stream = new Response(new TextEncoder().encode(text)).body?.pipeThrough(
		new CompressionStream("gzip"),
	);
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

function pageview(distinctId: string) {
	return {
		event: "$pageview",
		properties: {
			distinct_id: distinctId,
			token: TEST_TOKEN,
			$device_id: distinctId,
			$session_id: "0193f2c0-0000-7000-8000-00000000aaaa",
			$window_id: "0193f2c0-0000-7000-8000-00000000bbbb",
			$current_url: "https://example.com/pricing?utm_source=hn",
			$host: "example.com",
			$pathname: "/pricing",
			$referrer: "https://news.ycombinator.com/",
			$lib: "web",
			$lib_version: "1.434.0",
			$browser: "Chrome",
			plan_interest: "enterprise",
		},
		timestamp: new Date().toISOString(),
		uuid: crypto.randomUUID(),
	};
}

/** Exactly what posthog-js puts on the wire: gzip, text/plain, no hints. */
async function postAsPostHogJs(path: string, body: unknown): Promise<Response> {
	const compressed = await gzip(JSON.stringify(body));
	return exports.default.fetch(
		new Request(`${ORIGIN}${path}`, {
			method: "POST",
			body: compressed,
			headers: { "content-type": "text/plain", origin: "https://example.com" },
		}),
	);
}

/** A v1 answer's per-event results. */
async function resultsOf(response: Response): Promise<Record<string, unknown>> {
	return ((await response.json()) as { results: Record<string, unknown> }).results;
}

let uid = 0;
beforeEach(() => {
	sink.events.length = 0;
	uid++;
});

describe("a PostHog SDK pointed at Plovent", () => {
	it("accepts a gzipped batch and lands canonical events", async () => {
		const distinctId = `visitor_${uid}`;
		const response = await postAsPostHogJs("/e/", {
			api_key: TEST_TOKEN,
			batch: [pageview(distinctId), pageview(distinctId)],
			sent_at: new Date().toISOString(),
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ status: "Ok" });
		expect(sink.events).toHaveLength(2);

		const event = sink.events[0];
		expect(event?.event).toBe("$pageview");
		expect(event?.distinct_id).toBe(distinctId);
		expect(event?.person_id).toMatch(/^[0-9a-f-]{36}$/);
		expect(event?.project_id).toBe("proj_test");
		expect(event?.host).toBe("example.com");
		expect(event?.pathname).toBe("/pricing");
		expect(event?.country).toBe("GB");
		expect(event?.lib).toBe("web");
		expect(event?.browser).toBe("Chrome");

		// The long tail stays in JSON; promoted keys are not duplicated there.
		const props = JSON.parse(event?.properties ?? "{}");
		expect(props.plan_interest).toBe("enterprise");
		expect(props.$browser).toBeUndefined();
		expect(props.distinct_id).toBeUndefined();
		expect(props.token).toBeUndefined();
	});

	it("gives both events from one visitor the same person", async () => {
		const distinctId = `visitor_${uid}`;
		await postAsPostHogJs("/e/", { api_key: TEST_TOKEN, batch: [pageview(distinctId)] });
		await postAsPostHogJs("/e/", { api_key: TEST_TOKEN, batch: [pageview(distinctId)] });

		expect(sink.events).toHaveLength(2);
		expect(sink.events[0]?.person_id).toBe(sink.events[1]?.person_id);
	});

	// PostHog's rule: when only the anonymous id has a person, the identified id
	// is attached to it and the person keeps its id. Nothing is merged.
	it("stitches an anonymous visitor to the user they become on $identify", async () => {
		const anon = `anon_${uid}`;
		const user = `user_${uid}`;

		await postAsPostHogJs("/e/", { api_key: TEST_TOKEN, batch: [pageview(anon)] });
		const anonPerson = sink.events[0]?.person_id;
		expect(anonPerson).toBe(await personIdFor("proj_test", anon));

		await postAsPostHogJs("/e/", {
			api_key: TEST_TOKEN,
			batch: [
				{
					event: "$identify",
					properties: {
						distinct_id: user,
						token: TEST_TOKEN,
						$anon_distinct_id: anon,
						$set: { email: `${user}@example.com` },
					},
					uuid: crypto.randomUUID(),
				},
			],
		});

		// The user joined the anonymous visitor's person, which the identify's
		// override records for the query layer.
		expect(sink.events[0]?.person_id).toBe(anonPerson);
		expect(await overridesFor(anon, user)).toMatchObject([
			{ distinct_id: user, person_id: anonPerson, version: 1 },
		]);

		// And the user's later events land on that person too.
		sink.events.length = 0;
		await postAsPostHogJs("/e/", { api_key: TEST_TOKEN, batch: [pageview(user)] });
		expect(sink.events[0]?.person_id).toBe(anonPerson);
		expect(JSON.parse(sink.events[0]?.person_properties ?? "{}").email).toBe(`${user}@example.com`);
	});

	// Under posthog-js defaults the anonymous visitor has no person, so the
	// identify creates one on the user, and the override re-points the
	// anonymous events stamped with the id derived from the anonymous id.
	it("re-points anonymous personless events through the identify's override", async () => {
		const anon = `anon_${uid}`;
		const user = `user_${uid}`;
		const anonymous = pageview(anon);
		anonymous.properties = {
			...anonymous.properties,
			$process_person_profile: false,
		} as typeof anonymous.properties;

		await postAsPostHogJs("/e/", { api_key: TEST_TOKEN, batch: [anonymous] });
		await postAsPostHogJs("/e/", {
			api_key: TEST_TOKEN,
			batch: [
				{
					event: "$identify",
					properties: { distinct_id: user, token: TEST_TOKEN, $anon_distinct_id: anon },
					uuid: crypto.randomUUID(),
				},
			],
		});

		const userPerson = await personIdFor("proj_test", user);
		expect(sink.events.map((e) => e.person_id)).toEqual([
			await personIdFor("proj_test", anon),
			userPerson,
		]);
		expect(await overridesFor(anon, user)).toMatchObject([
			{ project_id: "proj_test", distinct_id: anon, person_id: userPerson, version: 1 },
		]);
	});

	it("gives a $groupidentify event a real person, not an empty one", async () => {
		const user = `user_${uid}`;
		await postAsPostHogJs("/e/", {
			api_key: TEST_TOKEN,
			batch: [
				{
					event: "$groupidentify",
					properties: {
						distinct_id: user,
						token: TEST_TOKEN,
						$group_type: "organization",
						$group_key: "org_42",
						$group_set: { name: "Acme", seats: 30 },
					},
					uuid: crypto.randomUUID(),
				},
			],
		});

		const event = sink.events[0];
		expect(event?.person_id).toMatch(/^[0-9a-f-]{36}$/);
		expect(event?.person_id).not.toBe("");

		// Group state lands in v1; until then the event keeps everything needed
		// to reconstruct it.
		const props = JSON.parse(event?.properties ?? "{}");
		expect(props.$group_type).toBe("organization");
		expect(props.$group_key).toBe("org_42");
		expect(props.$group_set).toEqual({ name: "Acme", seats: 30 });
	});

	it("applies $unset to the person rather than dropping it", async () => {
		const user = `user_${uid}`;
		await postAsPostHogJs("/e/", {
			api_key: TEST_TOKEN,
			batch: [
				{
					event: "$set",
					properties: {
						distinct_id: user,
						token: TEST_TOKEN,
						$set: { plan: "pro", email: "a@example.com" },
					},
					uuid: crypto.randomUUID(),
				},
			],
		});

		sink.events.length = 0;
		await postAsPostHogJs("/e/", {
			api_key: TEST_TOKEN,
			batch: [
				{
					event: "$set",
					properties: { distinct_id: user, token: TEST_TOKEN, $unset: ["plan"] },
					uuid: crypto.randomUUID(),
				},
			],
		});

		// The snapshot on the event reflects the person after the unset landed.
		const personProps = JSON.parse(sink.events[0]?.person_properties ?? "{}");
		expect(personProps.plan).toBeUndefined();
		expect(personProps.email).toBe("a@example.com");
	});

	describe("an anonymous visitor under posthog-js defaults", () => {
		// person_profiles: 'identified_only' marks every anonymous event personless.
		const anonymousPageview = (id: string) => {
			const event = pageview(id);
			return { ...event, properties: { ...event.properties, $process_person_profile: false } };
		};

		/** The tables in a distinct id's PersonDO: none unless something was written. */
		async function storedTables(distinctId: string): Promise<unknown[]> {
			const stub = env.PERSON.getByName(await personIdFor("proj_test", distinctId));
			return runInDurableObject(stub, (_instance, state) =>
				state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
			);
		}

		// PostHog looks up the person behind a personless event, and so does
		// this — but a lookup writes nothing, so the object keeps no storage.
		it("stores nothing for them", async () => {
			const anon = `anon_${uid}`;
			await postAsPostHogJs("/e/", {
				api_key: TEST_TOKEN,
				batch: [anonymousPageview(anon), anonymousPageview(anon)],
			});

			expect(sink.events).toHaveLength(2);
			// PostHog's protocol: a personless event creates no person. Checked
			// against the object's own storage, not inferred.
			expect(await storedTables(anon)).toEqual([]);
		});

		it("still stores a person_id, derived from the distinct_id", async () => {
			const anon = `anon_${uid}`;
			await postAsPostHogJs("/e/", { api_key: TEST_TOKEN, batch: [anonymousPageview(anon)] });

			expect(sink.events[0]?.person_id).toBe(await personIdFor("proj_test", anon));
			expect(sink.events[0]?.person_properties).toBe("{}");
		});
	});

	// The property the whole fix rests on. A server SDK often sends personless
	// events for users who are identified. Because a new person's id is derived
	// the same way a personless event derives one, the two agree with no lookup.
	it("gives an identified user's personless events the same person as their others", async () => {
		const user = `user_${uid}`;
		await postAsPostHogJs("/e/", {
			api_key: TEST_TOKEN,
			batch: [
				{
					event: "$identify",
					properties: { distinct_id: user, token: TEST_TOKEN, $set: { plan: "pro" } },
					uuid: crypto.randomUUID(),
				},
			],
		});
		const identified = sink.events[0]?.person_id;

		sink.events.length = 0;
		await exports.default.fetch(
			new Request(`${ORIGIN}/batch/`, {
				method: "POST",
				body: JSON.stringify({
					api_key: TEST_TOKEN,
					batch: [
						{
							event: "invoice_paid",
							distinct_id: user,
							properties: { $lib: "posthog-node", $process_person_profile: false },
						},
					],
				}),
				headers: { "content-type": "application/json" },
			}),
		);

		expect(identified).toBeDefined();
		expect(sink.events[0]?.person_id).toBe(identified);
	});

	it("keeps $anon_distinct_id on the stored $identify row, as PostHog does", async () => {
		const anon = `anon_${uid}`;
		await postAsPostHogJs("/e/", {
			api_key: TEST_TOKEN,
			batch: [
				{
					event: "$identify",
					properties: { distinct_id: `user_${uid}`, token: TEST_TOKEN, $anon_distinct_id: anon },
					uuid: crypto.randomUUID(),
				},
			],
		});
		// PostHog keeps it too. The authoritative record of where the anonymous
		// id's events belong is the override; this is the raw request, kept.
		expect(JSON.parse(sink.events[0]?.properties ?? "{}").$anon_distinct_id).toBe(anon);
	});

	it("accepts a posthog-node style batch with top-level distinct_id", async () => {
		const response = await exports.default.fetch(
			new Request(`${ORIGIN}/batch/`, {
				method: "POST",
				body: JSON.stringify({
					api_key: TEST_TOKEN,
					batch: [
						{
							event: "user_signed_up",
							distinct_id: `server_${uid}`,
							properties: { $lib: "posthog-node", $lib_version: "5.52.4", plan: "pro" },
							timestamp: new Date().toISOString(),
						},
					],
					sent_at: new Date().toISOString(),
				}),
				headers: { "content-type": "application/json" },
			}),
		);

		expect(response.status).toBe(200);
		expect(sink.events[0]?.distinct_id).toBe(`server_${uid}`);
		expect(sink.events[0]?.lib).toBe("posthog-node");
	});

	it("rejects an unknown token with 401 and stores nothing", async () => {
		const response = await postAsPostHogJs("/e/", {
			api_key: "phc_wrong",
			batch: [pageview(`visitor_${uid}`)],
		});

		expect(response.status).toBe(401);
		expect(sink.events).toHaveLength(0);
	});

	it("answers preflight so the browser will send anything at all", async () => {
		const response = await exports.default.fetch(
			new Request(`${ORIGIN}/e/`, {
				method: "OPTIONS",
				headers: {
					origin: "https://example.com",
					"access-control-request-method": "POST",
					"access-control-request-headers": "content-type",
				},
			}),
		);

		expect(response.status).toBe(204);
		// Echoed, not "*", because the SDK sends credentials.
		expect(response.headers.get("access-control-allow-origin")).toBe("https://example.com");
		expect(response.headers.get("access-control-allow-credentials")).toBe("true");
		expect(response.headers.get("access-control-expose-headers")).toContain("Retry-After");
		// Kept by the browser for a day (Chrome holds it two hours at most), so a
		// page's later batches send without asking again.
		expect(response.headers.get("access-control-max-age")).toBe("86400");
	});

	it("returns a flags response the SDK can parse without clearing nothing", async () => {
		const response = await exports.default.fetch(
			new Request(`${ORIGIN}/flags/?v=2`, {
				method: "POST",
				body: JSON.stringify({ token: TEST_TOKEN, distinct_id: `visitor_${uid}` }),
				headers: { "content-type": "application/json", origin: "https://example.com" },
			}),
		);

		expect(response.status).toBe(200);
		const body = (await response.json()) as Record<string, unknown>;
		expect(body.flags).toEqual({});
		// Must be false, or the SDK merges instead of replacing and stale flags
		// never clear.
		expect(body.errorsWhileComputingFlags).toBe(false);
		// Remote config comes with it only when asked, as PostHog's service
		// answers: posthog-js reads compression from `/array/<token>/config`.
		expect(body.supportedCompression).toBeUndefined();
		const withConfig = await exports.default.fetch(
			new Request(`${ORIGIN}/flags/?v=2&config=true`, {
				method: "POST",
				body: JSON.stringify({ token: TEST_TOKEN, distinct_id: `visitor_${uid}` }),
				headers: { "content-type": "application/json", origin: "https://example.com" },
			}),
		);
		const configured = (await withConfig.json()) as Record<string, unknown>;
		expect(configured.supportedCompression).toContain("gzip-js");
		expect(configured.hasFeatureFlags).toBe(false);
	});

	it("serves remote config as PostHog's does, compression on", async () => {
		const response = await exports.default.fetch(
			new Request(`${ORIGIN}/array/${TEST_TOKEN}/config`, {
				headers: { origin: "https://example.com" },
			}),
		);

		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("public, max-age=300");
		expect(response.headers.get("vary")).toContain("Referer");
		const config = (await response.json()) as Record<string, unknown>;
		expect(config.supportedCompression).toContain("gzip-js");
		// No flags in this project, so the SDK is told not to bother asking.
		expect(config.hasFeatureFlags).toBe(false);
		expect(config.analytics).toEqual({ endpoint: "/i/v0/e/" });
		// Without it, iOS and Android register the device for push, here unserved.
		expect(config.push).toEqual({ appIds: [] });
		// What only SDKs older than any PostHog serves read is gone.
		for (const legacy of ["defaultIdentifiedOnly", "isAuthenticated", "toolbarParams", "config"]) {
			expect(config, legacy).not.toHaveProperty(legacy);
		}
	});

	it("wraps the config in a function for the script tag, as PostHog does", async () => {
		const response = await exports.default.fetch(
			new Request(`${ORIGIN}/array/${TEST_TOKEN}/config.js`),
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("application/javascript");
		const window: {
			_POSTHOG_REMOTE_CONFIG?: Record<
				string,
				{ config: Record<string, unknown>; siteApps: unknown[] }
			>;
		} = {};
		new Function("window", await response.text())(window);
		const loaded = window._POSTHOG_REMOTE_CONFIG?.[TEST_TOKEN];
		expect(loaded?.siteApps).toEqual([]);
		expect(loaded?.config.supportedCompression).toContain("gzip-js");
		expect(loaded?.config).not.toHaveProperty("siteApps");
	});

	it("checks a remote config token as PostHog does, before looking it up", async () => {
		const status = async (token: string) =>
			(await exports.default.fetch(new Request(`${ORIGIN}/array/${token}/config`))).status;
		expect(await status("")).toBe(401);
		expect(await status("%")).toBe(400);
		expect(await status("phc_has.a.dot")).toBe(400);
		expect(await status("a".repeat(201))).toBe(400);
		expect(await status("phc_no_such_project")).toBe(404);
		const posted = await exports.default.fetch(
			new Request(`${ORIGIN}/array/${TEST_TOKEN}/config`, { method: "POST" }),
		);
		expect(posted.status).toBe(405);
	});

	it("refuses OpenTelemetry traces as PostHog's intake refuses, so SDKs drop them", async () => {
		for (const signal of ["traces"]) {
			const response = await exports.default.fetch(
				new Request(`${ORIGIN}/i/v1/${signal}?token=${TEST_TOKEN}`, {
					method: "POST",
					headers: { "content-type": "application/json", origin: "https://example.com" },
					body: "{}",
				}),
			);
			expect(response.status, signal).toBe(404);
			expect(response.headers.get("access-control-allow-origin")).toBe("https://example.com");
			expect(await response.json()).toEqual({ error: `${signal} are not served here` });
		}
	});

	it("keeps OpenTelemetry logs as posthog-js sends them: gzip as text/plain, the token in the query", async () => {
		logSink.rows.length = 0;
		const body = JSON.stringify({
			resourceLogs: [
				{
					resource: {
						attributes: [
							{ key: "service.name", value: { stringValue: "posthog-browser-logs" } },
							{ key: "telemetry.sdk.name", value: { stringValue: "web" } },
						],
					},
					scopeLogs: [
						{
							scope: { name: "console", version: "1.435.6" },
							logRecords: [
								{
									timeUnixNano: `${Date.now()}000000`,
									observedTimeUnixNano: `${Date.now()}000000`,
									severityNumber: 17,
									severityText: "ERROR",
									body: { stringValue: '"hello"' },
									attributes: [
										{ key: "log.source", value: { stringValue: "console.error" } },
										{ key: "posthogDistinctId", value: { stringValue: `v_${uid}` } },
									],
								},
							],
						},
					],
				},
			],
		});
		const response = await exports.default.fetch(
			new Request(`${ORIGIN}/i/v1/logs?token=${TEST_TOKEN}`, {
				method: "POST",
				body: await gzip(body),
				headers: { "content-type": "text/plain", origin: "https://example.com" },
			}),
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("access-control-allow-origin")).toBe("https://example.com");
		expect(await response.json()).toEqual({});
		expect(logSink.rows).toHaveLength(1);
		expect(logSink.rows[0]).toMatchObject({
			project_id: "proj_test",
			body: '"hello"',
			severity_text: "error",
			severity_number: 17,
			service_name: "posthog-browser-logs",
			instrumentation_scope: "console@1.435.6",
			attributes: { "log.source": "console.error", posthogDistinctId: `v_${uid}` },
		});

		const refused = async (url: string, init: RequestInit) => {
			const answer = await exports.default.fetch(new Request(url, { method: "POST", ...init }));
			return [answer.status, await answer.json()];
		};
		expect(await refused(`${ORIGIN}/i/v1/logs?token=phc_nobody`, { body: "{}" })).toEqual([
			401,
			{ error: "Unknown project token" },
		]);
		expect(await refused(`${ORIGIN}/v1/logs`, { body: "{}" })).toEqual([
			401,
			{ error: "No token provided" },
		]);
		const [status, error] = await refused(`${ORIGIN}/v1/logs`, {
			body: "{}",
			headers: { authorization: `Bearer ${TEST_TOKEN}` },
		});
		expect(status).toBe(400);
		expect((error as { error: string }).error).toMatch(/^Failed to decode JSON: /);
	});

	it("keeps OpenTelemetry metrics as posthog-js sends them: a delta count and a histogram, gzip as text/plain", async () => {
		metricSink.rows.length = 0;
		const nanos = `${Date.now()}000000`;
		const body = JSON.stringify({
			resourceMetrics: [
				{
					resource: {
						attributes: [
							{ key: "service.name", value: { stringValue: "unknown_service" } },
							{ key: "telemetry.sdk.name", value: { stringValue: "web" } },
						],
					},
					scopeMetrics: [
						{
							scope: { name: "posthog-js", version: "1.435.6" },
							metrics: [
								{
									name: "checkout.clicked",
									unit: "",
									sum: {
										aggregationTemporality: 1,
										isMonotonic: true,
										dataPoints: [
											{
												startTimeUnixNano: nanos,
												timeUnixNano: nanos,
												asDouble: 3,
												attributes: [{ key: "plan", value: { stringValue: "pro" } }],
											},
										],
									},
								},
								{
									name: "page.load",
									unit: "ms",
									histogram: {
										aggregationTemporality: 1,
										dataPoints: [
											{
												startTimeUnixNano: nanos,
												timeUnixNano: nanos,
												count: 2,
												sum: 30,
												min: 10,
												max: 20,
												bucketCounts: [0, 0, 1, 1, 0],
												explicitBounds: [0, 5, 10, 25],
											},
										],
									},
								},
							],
						},
					],
				},
			],
		});
		const response = await exports.default.fetch(
			new Request(`${ORIGIN}/i/v1/metrics?token=${TEST_TOKEN}`, {
				method: "POST",
				body: await gzip(body),
				headers: { "content-type": "text/plain", origin: "https://example.com" },
			}),
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("access-control-allow-origin")).toBe("https://example.com");
		expect(await response.json()).toEqual({});
		expect(metricSink.rows.map((row) => [row.metric_name, row.metric_type, row.value])).toEqual([
			["checkout.clicked", "sum", 3],
			["page.load", "histogram", 30],
		]);
		expect(metricSink.rows[0]).toMatchObject({
			project_id: "proj_test",
			service_name: "unknown_service",
			instrumentation_scope: "posthog-js@1.435.6",
			aggregation_temporality: "delta",
			is_monotonic: true,
			attributes: { plan: "pro" },
		});
		expect(metricSink.rows[1]).toMatchObject({
			count: 2,
			unit: "ms",
			histogram_bounds: [0, 5, 10, 25],
			histogram_counts: ["0", "0", "1", "1", "0"],
		});

		const refused = async (url: string, init: RequestInit) => {
			const answer = await exports.default.fetch(new Request(url, { method: "POST", ...init }));
			return [answer.status, await answer.json()];
		};
		expect(await refused(`${ORIGIN}/i/v1/metrics?token=phc_nobody`, { body: "{}" })).toEqual([
			401,
			{ error: "Unknown project token" },
		]);
		const [status, error] = await refused(`${ORIGIN}/v1/metrics`, {
			body: "{}",
			headers: { authorization: `Bearer ${TEST_TOKEN}` },
		});
		expect(status).toBe(400);
		expect((error as { error: string }).error).toMatch(/^Failed to decode JSON: /);
	});

	it("tells the SDK to stop uploading recordings rather than binning them", async () => {
		const response = await postAsPostHogJs("/s/", [
			{ event: "$snapshot", properties: { distinct_id: `v_${uid}`, token: TEST_TOKEN } },
		]);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ status: "Ok", quota_limited: ["recordings"] });
	});

	it("answers a health check, at the root", async () => {
		const response = await exports.default.fetch(new Request(`${HOST}/_health`));
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ service: "plovent", status: "ok" });
	});

	it("serves PostHog's protocol only under its prefix, but for posthog-ruby's batches", async () => {
		const batch = [
			{ event: "$pageview", properties: { distinct_id: `v_${uid}`, token: TEST_TOKEN } },
		];
		for (const path of ["/e/", "/i/v0/e/", "/flags/", `/array/${TEST_TOKEN}/config`]) {
			const response = await exports.default.fetch(
				new Request(`${HOST}${path}`, { method: path.startsWith("/array") ? "GET" : "POST" }),
			);
			expect(response.status, path).toBe(404);
		}
		// posthog-ruby keeps only the host of its URL for capture, and sends here.
		const ruby = await exports.default.fetch(
			new Request(`${HOST}/batch/`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ api_key: TEST_TOKEN, batch }),
			}),
		);
		expect(ruby.status).toBe(200);
	});
});

describe("a v1 SDK pointed at Plovent", () => {
	const PATH = "/i/v1/analytics/events";

	function v1Event(distinctId: string, extra: Record<string, unknown> = {}) {
		return {
			event: "$pageview",
			uuid: crypto.randomUUID(),
			distinct_id: distinctId,
			timestamp: new Date().toISOString(),
			session_id: "0193f2c0-0000-7000-8000-00000000aaaa",
			properties: { $current_url: "https://example.com/pricing" },
			...extra,
		};
	}

	/** As posthog-node sends it in v1 mode: gzip, and every required header. */
	async function postAsV1(
		events: unknown[],
		headers: Record<string, string> = {},
		path = PATH,
	): Promise<Response> {
		const body = await gzip(
			JSON.stringify({ created_at: new Date().toISOString(), batch: events }),
		);
		return exports.default.fetch(
			new Request(`${ORIGIN}${path}`, {
				method: "POST",
				body,
				headers: {
					authorization: `Bearer ${TEST_TOKEN}`,
					"content-type": "application/json",
					"content-encoding": "gzip",
					"user-agent": "posthog-node/5.52.4",
					"PostHog-Sdk-Info": "posthog-node/5.52.4",
					"PostHog-Attempt": "1",
					"PostHog-Request-Id": crypto.randomUUID(),
					"PostHog-Request-Timestamp": new Date().toISOString(),
					...headers,
				},
			}),
		);
	}

	it("stores each event and answers ok for each, by uuid", async () => {
		const distinctId = `v1_visitor_${uid}`;
		const events = [v1Event(distinctId), v1Event(distinctId)];
		const response = await postAsV1(events);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			results: Object.fromEntries(events.map((e) => [e.uuid, { result: "ok" }])),
		});
		expect(sink.events.map((e) => e.event_id)).toEqual(events.map((e) => e.uuid));
		const stored = sink.events[0];
		expect(stored?.person_id).toBe(await personIdFor("proj_test", distinctId));
		expect(stored?.session_id).toBe("0193f2c0-0000-7000-8000-00000000aaaa");
		// From the PostHog-Sdk-Info header.
		expect(stored?.lib).toBe("posthog-node");
		expect(stored?.lib_version).toBe("5.52.4");
	});

	it("drops a malformed event and stores the rest", async () => {
		const distinctId = `v1_visitor_${uid}`;
		const good = v1Event(distinctId);
		const bad = v1Event(distinctId, { timestamp: "last tuesday" });
		const response = await postAsV1([good, bad]);

		expect(await resultsOf(response)).toEqual({
			[good.uuid]: { result: "ok" },
			[bad.uuid]: { result: "drop", details: "invalid_event_timestamp" },
		});
		expect(sink.events.map((e) => e.event_id)).toEqual([good.uuid]);
	});

	it("keeps a known-bad distinct id's events, without a person or a Durable Object", async () => {
		const event = v1Event("undefined", { options: { process_person_profile: true } });
		const response = await postAsV1([event]);

		expect((await resultsOf(response))[event.uuid]).toEqual({
			result: "ok",
			details: "person_processing_disabled",
		});
		expect(sink.events[0]?.person_mode).toBe("propertyless");
		const tables = await runInDurableObject(
			env.PERSON.getByName(await personIdFor("proj_test", "undefined")),
			(_instance, state) =>
				state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
		);
		expect(tables).toEqual([]);
	});

	it("merges on $identify, as the first protocol does", async () => {
		const anon = `v1_anon_${uid}`;
		const user = `v1_user_${uid}`;
		await postAsV1([v1Event(anon)]);
		await postAsV1([
			v1Event(user, {
				event: "$identify",
				properties: { $anon_distinct_id: anon, $set: { plan: "pro" } },
			}),
		]);
		const identify = sink.events.find((e) => e.event === "$identify");
		expect(identify?.person_id).toBe(await personIdFor("proj_test", anon));
		expect(JSON.parse(identify?.person_properties ?? "{}")).toMatchObject({ plan: "pro" });
	});

	it("refuses a request without a token, with PostHog's error body", async () => {
		const unauthenticated = await exports.default.fetch(
			new Request(`${ORIGIN}${PATH}`, { method: "POST", body: "{}" }),
		);
		expect(unauthenticated.status).toBe(401);
		expect(await unauthenticated.json()).toMatchObject({ error: "missing_authorization" });
	});

	it("refuses an unknown project token with 401", async () => {
		const response = await postAsV1([v1Event("a")], { authorization: "Bearer phc_nobody" });
		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({ error: "invalid_api_token" });
		expect(sink.events).toEqual([]);
	});

	it("echoes the request id", async () => {
		const requestId = crypto.randomUUID();
		const response = await postAsV1([v1Event("a")], { "PostHog-Request-Id": requestId });
		expect(response.headers.get("PostHog-Request-Id")).toBe(requestId);
	});

	it("takes AI events at the AI endpoint, and drops any other event", async () => {
		const distinctId = `v1_llm_${uid}`;
		const generation = v1Event(distinctId, {
			event: "$ai_generation",
			properties: { $ai_model: "claude-opus-5", $ai_trace_id: "trace-1", $ai_input_tokens: 12 },
		});
		const pageview = v1Event(distinctId);
		const response = await postAsV1([generation, pageview], {}, "/i/v1/ai/events");

		expect(await resultsOf(response)).toEqual({
			[generation.uuid]: { result: "ok" },
			[pageview.uuid]: { result: "drop", details: "misrouted_event" },
		});
		expect(sink.events.map((e) => e.event_id)).toEqual([generation.uuid]);
		expect(JSON.parse(sink.events[0]?.properties ?? "{}")).toMatchObject({
			$ai_model: "claude-opus-5",
			$ai_input_tokens: 12,
		});
	});

	it("lets an AI event read its person but never create or change one", async () => {
		const stranger = `v1_llm_stranger_${uid}`;
		await postAsV1(
			[v1Event(stranger, { event: "$ai_generation", properties: { $set: { plan: "free" } } })],
			{},
			"/i/v1/ai/events",
		);
		const unseen = await personCell(
			env.PERSON,
			"proj_test",
			await personIdFor("proj_test", stranger),
		).describe();
		expect(unseen.person).toBeNull();
		expect(sink.events[0]).toMatchObject({
			person_id: await personIdFor("proj_test", stranger),
			person_mode: "full",
			person_properties: "{}",
		});

		const known = `v1_llm_known_${uid}`;
		await postAsV1([v1Event(known, { properties: { $set: { plan: "pro" } } })]);
		await postAsV1([
			v1Event(known, { event: "$ai_generation", properties: { $set: { plan: "enterprise" } } }),
		]);
		const described = await personCell(
			env.PERSON,
			"proj_test",
			await personIdFor("proj_test", known),
		).describe();
		expect(JSON.parse(described.person?.properties_json ?? "{}")).toMatchObject({ plan: "pro" });
		const ai = sink.events.find((e) => e.event === "$ai_generation" && e.distinct_id === known);
		expect(JSON.parse(ai?.person_properties ?? "{}")).toMatchObject({ plan: "pro" });
		expect(JSON.parse(ai?.properties ?? "{}")).not.toHaveProperty("$set");
	});

	it("answers preflight with v1's CORS, kept by the browser for a day", async () => {
		// What @plovent/browser's Capture V1 sends asks a preflight: every one of its headers.
		const requested =
			"authorization, content-type, posthog-attempt, posthog-request-id, posthog-request-timestamp, posthog-sdk-info";
		const response = await exports.default.fetch(
			new Request(`${ORIGIN}${PATH}`, {
				method: "OPTIONS",
				headers: {
					origin: "https://example.com",
					"access-control-request-method": "POST",
					"access-control-request-headers": requested,
				},
			}),
		);
		expect(response.status).toBe(204);
		expect(response.headers.get("access-control-allow-origin")).toBe("https://example.com");
		expect(response.headers.get("access-control-allow-headers")).toBe(requested);
		// A page's later batches send without asking again (Chrome holds it two hours at most).
		expect(response.headers.get("access-control-max-age")).toBe("86400");
	});
});

// Groups: PostHog's `$groupidentify` writes the group, and its cell in a GroupDO holds it.
describe("a group", () => {
	it("is written by $groupidentify, and merged by the next one", async () => {
		const key = `acme_${uid}`;
		const send = (properties: Record<string, unknown>) =>
			postAsPostHogJs("/e/", {
				api_key: TEST_TOKEN,
				batch: [
					{
						event: "$groupidentify",
						properties: {
							distinct_id: `member_${uid}`,
							token: TEST_TOKEN,
							$group_type: "company",
							$group_key: key,
							...properties,
						},
					},
				],
			});

		expect((await send({ $group_set: { plan: "pro" } })).status).toBe(200);
		expect((await send({ $group_set: { seats: 12 } })).status).toBe(200);

		const described = await groupCell(
			env.GROUP,
			"proj_test",
			await groupIdFor("company", key),
		).describe();
		expect(described.group).toMatchObject({
			project_id: "proj_test",
			group_type: "company",
			group_key: key,
			version: 2,
		});
		expect(JSON.parse(described.group?.properties ?? "{}")).toEqual({ plan: "pro", seats: 12 });
		// The events are stored as well, carrying no groups of their own.
		expect(sink.events.map((e) => e.event)).toEqual(["$groupidentify", "$groupidentify"]);
	});

	it("is not written by an event that only names it", async () => {
		const key = `unseen_${uid}`;
		const response = await postAsPostHogJs("/e/", {
			api_key: TEST_TOKEN,
			batch: [
				{
					event: "$pageview",
					properties: {
						distinct_id: `member_${uid}`,
						token: TEST_TOKEN,
						$groups: { company: key },
					},
				},
			],
		});
		expect(response.status).toBe(200);
		expect(JSON.parse(sink.events[0]?.groups ?? "{}")).toEqual({ company: key });
		const described = await groupCell(
			env.GROUP,
			"proj_test",
			await groupIdFor("company", key),
		).describe();
		expect(described.group).toBeNull();
	});
});

// Routes no current SDK uses are gone.
describe("the legacy routes", () => {
	it.each(["/decide/", "/engage/", "/track/", "/capture/"])("does not answer %s", async (path) => {
		const response = await postAsPostHogJs(path, { api_key: TEST_TOKEN, batch: [pageview("a")] });
		expect(response.status).toBe(404);
		expect(sink.events).toEqual([]);
	});
});
