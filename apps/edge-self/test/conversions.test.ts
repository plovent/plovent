/**
 * Conversions end to end (API.md §5.61), as the deployment wires them
 * (`app.ts`'s `conversionsOf` and `capture.ts`'s `matchesOf`): `POST /v0/conversions`
 * through the real API and token object, its conversions claimed in real
 * `ConversionsDO`s and stored by the real ingest; an identify's email kept by
 * the real indexer under the real key, and a conversion naming that email's
 * hash reaching the person; two requests at once with the same conversions
 * in opposite orders storing each once; and the person's erasure forgetting
 * the match.
 */

import { MemorySink, NoopMeter, StaticTenantResolver } from "@plovent/adapters";
import { type ConversionsDeps, handleApi, objectTokenStore } from "@plovent/api";
import { emailIndexer, emailMatchKeyer, emailSha256, objectConversions } from "@plovent/dedupe";
import { type IngestDeps, ingest, type PersonRef } from "@plovent/ingest";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const ADMIN = "admin-secret-for-conversion-tests";
const ROOT = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));

let n = 0;

async function deployment() {
	const project = `conv${n++}`;
	const token = `phc_${project}`;
	const sink = new MemorySink();
	const objects = objectConversions(env.CONVERSIONS);
	const key = emailMatchKeyer(ROOT);
	const work: Promise<unknown>[] = [];
	/** Each event the person layer was asked to write a person for, by name. */
	const processed: string[] = [];
	const deps: IngestDeps = {
		tenants: new StaticTenantResolver(token, project),
		people: {
			touches: 0,
			process: async (_p, distinctId, steps) => {
				processed.push(distinctId);
				return {
					results: steps.map((): PersonRef => ({
						person_id: `person-${distinctId}`,
						properties: {},
						created_at: 0,
					})),
					cached: true,
				};
			},
			// Ada's person, as their identify left it: what a conversion of theirs reads.
			lookup: async (_p, distinctId) =>
				distinctId === "ada-account"
					? {
							person_id: "person-ada-account",
							properties: { email: "ada@example.com" },
							created_at: 0,
						}
					: null,
		},
		sink,
		meter: new NoopMeter(),
		clock: { now: () => Date.now() },
		// As `matchesOf`: the project's matching read from its settings object.
		matches: emailIndexer({
			objects,
			key,
			on: async (asked) => {
				const body = await objects.readSettings(asked);
				return (
					body !== null && (JSON.parse(body) as { email_match?: boolean }).email_match === true
				);
			},
			waitUntil: (promise) => void work.push(promise),
		}),
	};
	const conversions: ConversionsDeps = {
		claim: (p, keys) => objects.claim(p, keys),
		match: (p, keys) => objects.match(p, keys),
		emailKey: key,
		readSettings: (p) => objects.readSettings(p),
		writeSettings: (p, body, expected) => objects.writeSettings(p, body, expected),
		// The deployment seals with `ENCRYPTION_KEY`'s box; what is sealed is not this test's.
		box: {
			seal: async (value, boundTo) => JSON.stringify({ value, boundTo }),
			open: async <T>(sealed: string, boundTo: string) => {
				const read = JSON.parse(sealed) as { value: T; boundTo: string };
				if (read.boundTo !== boundTo) throw new Error("bound elsewhere");
				return read.value;
			},
		},
		ingest: async (target, events) => {
			const ingested = await ingest(
				{ token: target.token, events: events.map((one) => ({ ...one })), sent_at: null, bytes: 1 },
				// As `conversionsOf`: the one caller whose events keep the endpoint's marks.
				{ ...deps, serverConversions: true },
			);
			return { over_limit: ingested.over_limit, outcomes: ingested.outcomes };
		},
	};
	const tokens = objectTokenStore(env.TOKENS);
	const call = async (method: string, path: string, bearer: string, body?: unknown) => {
		const response = await handleApi(
			new Request(`https://deployment.example${path}`, {
				method,
				headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			{ ADMIN_TOKEN: ADMIN, PROJECT_ID: project, PROJECT_TOKEN: token },
			{ tokens, now: () => Date.now(), conversions },
		);
		if (!response) throw new Error("not an API path");
		return { status: response.status, body: (await response.json()) as Record<string, unknown> };
	};
	const server = (
		await call("POST", "/v0/tokens", ADMIN, { label: "crm", scopes: ["conversions"] })
	).body.token as string;
	return { project, token, sink, objects, deps, work, call, server, processed };
}

const statuses = (body: Record<string, unknown>) =>
	(body.results as { status: string }[]).map((one) => one.status);

describe("conversions, as the deployment wires them", () => {
	it("reaches the person whose identify set the email, under the project's own key", async () => {
		const d = await deployment();
		expect(
			(await d.call("PATCH", "/v0/conversions/settings", ADMIN, { email_match: true })).status,
		).toBe(200);
		await ingest(
			{
				token: d.token,
				events: [
					{
						event: "$identify",
						uuid: crypto.randomUUID(),
						distinct_id: "ada-account",
						properties: { $anon_distinct_id: "anon-1", $set: { email: " Ada@Example.com" } },
					},
				],
				sent_at: null,
				bytes: 1,
			},
			d.deps,
		);
		await Promise.all(d.work);
		const sent = await d.call("POST", "/v0/conversions", d.server, {
			event_id: "deal-9",
			event: "deal_won",
			email_sha256: await emailSha256("ada@example.com"),
			revenue: 1200,
			currency: "USD",
			source: "hubspot",
		});
		expect(sent.status).toBe(200);
		expect(sent.body.results).toEqual([
			expect.objectContaining({ status: "accepted", matched_by: "email" }),
		]);
		const won = d.sink.events.find((event) => event.event === "deal_won");
		expect(won?.distinct_id).toBe("ada-account");
		expect(JSON.parse(won?.properties ?? "{}")).toMatchObject({ revenue: 1200, currency: "USD" });
		// The person's own, read and never written: their email goes with it to an ad platform.
		expect(won?.person_id).toBe("person-ada-account");
		expect(JSON.parse(won?.person_properties ?? "{}")).toEqual({ email: "ada@example.com" });
		expect(d.processed).toEqual(["ada-account"]);

		// Erased: every object of the project forgets the person's email.
		expect(await d.objects.forget(d.project, ["anon-1", "ada-account"])).toBe(1);
		const after = await d.call("POST", "/v0/conversions", d.server, {
			event_id: "deal-10",
			email_sha256: await emailSha256("ada@example.com"),
		});
		expect(after.body.results).toEqual([
			expect.objectContaining({ status: "rejected", reason: "no_match" }),
		]);
	});

	it("stores each once from two requests at once naming the same conversions in opposite orders", async () => {
		const d = await deployment();
		const batch = Array.from({ length: 12 }, (_, i) => ({
			event_id: `o-${i}`,
			distinct_id: `u-${i}`,
		}));
		const [one, two] = await Promise.all([
			d.call("POST", "/v0/conversions", d.server, batch),
			d.call("POST", "/v0/conversions", d.server, [...batch].reverse()),
		]);
		const accepted =
			statuses(one.body).filter((s) => s === "accepted").length +
			statuses(two.body).filter((s) => s === "accepted").length;
		expect(accepted).toBe(12);
		// What either took is never stored twice; what was `retry` is a duplicate sent again.
		const again = await d.call("POST", "/v0/conversions", d.server, batch);
		expect(new Set(statuses(again.body))).toEqual(new Set(["duplicate"]));
		const stored = d.sink.events.map(
			(event) =>
				(JSON.parse(event.properties) as { $conversion_event_id: string }).$conversion_event_id,
		);
		// Each once: as many as the batch, and every one of it.
		expect(stored).toHaveLength(batch.length);
		expect(new Set(stored)).toEqual(new Set(batch.map((one) => one.event_id)));
	});

	it("dedupes in the project across requests whoever they name", async () => {
		const d = await deployment();
		await d.call("POST", "/v0/conversions", d.server, { event_id: "x", distinct_id: "a" });
		const again = await d.call("POST", "/v0/conversions", d.server, {
			event_id: "x",
			distinct_id: "b",
		});
		expect(statuses(again.body)).toEqual(["duplicate"]);
		expect(d.sink.events).toHaveLength(1);
	});
});
