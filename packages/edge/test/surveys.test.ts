/**
 * `/api/surveys` and remote config's `surveys`, as PostHog serves them to
 * posthog-js (`rust/hypercache-server` at `6e7cc9f`: `src/api/surveys.rs`'s
 * tests, and `posthog/models/remote_config.py`'s `build_config`): the token
 * checked first, an unknown one answered with none, and surveys turned on
 * in remote config only for a project that opted in and has some running.
 */

import { StaticTenantResolver } from "@plovent/adapters";
import type { Definitions, FlagsPort } from "@plovent/flags";
import type { IngestDeps } from "@plovent/ingest";
import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/router.ts";

const TOKEN = "phc_surveys_test";
const ORIGIN = "https://ingest.example.test/posthog";

const RUNNING = [{ id: "0190e0ad-0000-7000-8000-000000000001", name: "NPS", type: "popover" }];

function edge(surveys: Record<string, unknown>[], surveysOptIn: boolean, fails = false) {
	const port: FlagsPort = {
		definitions: async (now): Promise<Definitions> => {
			if (fails) throw new Error("the object is away");
			return {
				flags: [],
				cohorts: [],
				tallies: [],
				tallyZone: "UTC",
				surveys,
				surveysOptIn,
				groupTypes: {},
				revision: 1,
				read_at: now,
			};
		},
		person: async () => null,
		timezone: "UTC",
		geoip: {},
	};
	return (request: Request) =>
		handleRequest(request, {
			deps: { tenants: new StaticTenantResolver(TOKEN, "p1") } as unknown as IngestDeps,
			flags: () => port,
		});
}

describe("/api/surveys: hypercache-server's surveys.rs", () => {
	const ask = edge(RUNNING, true);

	it("the running surveys, by the token in the query, `token` or `api_key`", async () => {
		for (const path of [
			`/api/surveys/?token=${TOKEN}`,
			`/api/surveys?token=${TOKEN}`,
			`/surveys/?api_key=${TOKEN}`,
		]) {
			const answer = await ask(
				new Request(`${ORIGIN}${path}`, { headers: { origin: "https://app.example" } }),
			);
			expect(answer.status, path).toBe(200);
			expect(await answer.json()).toEqual({ surveys: RUNNING });
			expect(answer.headers.get("access-control-allow-origin")).toBe("https://app.example");
		}
	});

	it("a POST's form token, the query's first", async () => {
		const form = (body: string, query = "") =>
			ask(
				new Request(`${ORIGIN}/api/surveys/${query}`, {
					method: "POST",
					headers: { "content-type": "application/x-www-form-urlencoded" },
					body,
				}),
			);
		expect(await (await form(`token=${TOKEN}`)).json()).toEqual({ surveys: RUNNING });
		expect(await (await form(`api_key=${TOKEN}`)).json()).toEqual({ surveys: RUNNING });
		expect((await form("token=phc_other", `?token=${TOKEN}`)).status).toBe(200);
		expect(await (await form("token=phc_other", `?token=${TOKEN}`)).json()).toEqual({
			surveys: RUNNING,
		});
		expect((await form("")).status).toBe(401);
	});

	it("test_missing_token, test_token_too_long, test_invalid_token_format: plain text, the token checked first", async () => {
		const missing = await ask(new Request(`${ORIGIN}/api/surveys/`));
		expect([missing.status, await missing.text()]).toEqual([401, "Token not provided"]);
		const long = await ask(new Request(`${ORIGIN}/api/surveys/?token=${"a".repeat(201)}`));
		expect([long.status, await long.text()]).toEqual([400, "Token too long"]);
		const dotted = await ask(new Request(`${ORIGIN}/api/surveys/?token=token.with.dots`));
		expect([dotted.status, await dotted.text()]).toEqual([400, "Invalid token format"]);
	});

	it("test_unknown_token, and a read that fails: none, as an SDK reads none to show", async () => {
		const unknown = await ask(new Request(`${ORIGIN}/api/surveys/?token=phc_nobody`));
		expect([unknown.status, await unknown.json()]).toEqual([200, { surveys: [] }]);
		const failing = edge(RUNNING, true, true);
		const failed = await failing(new Request(`${ORIGIN}/api/surveys/?token=${TOKEN}`));
		expect([failed.status, await failed.json()]).toEqual([200, { surveys: [] }]);
	});

	it("HEAD: JSON, no body", async () => {
		const head = await ask(
			new Request(`${ORIGIN}/api/surveys/?token=${TOKEN}`, { method: "HEAD" }),
		);
		expect([head.status, head.headers.get("content-type"), await head.text()]).toEqual([
			200,
			"application/json",
			"",
		]);
	});
});

describe("remote config's surveys: build_config", () => {
	const config = async (surveys: Record<string, unknown>[], optIn: boolean) =>
		(await (await edge(surveys, optIn)(new Request(`${ORIGIN}/array/${TOKEN}/config`))).json()) as {
			surveys: unknown;
		};

	it("the running surveys for a project that opted in and has some; false otherwise", async () => {
		expect((await config(RUNNING, true)).surveys).toEqual(RUNNING);
		expect((await config([], true)).surveys).toBe(false);
		expect((await config(RUNNING, false)).surveys).toBe(false);
	});

	it("with the flags, where asked", async () => {
		const answer = await edge(
			RUNNING,
			true,
		)(
			new Request(`${ORIGIN}/flags/?config=true`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ token: TOKEN, distinct_id: "ada" }),
			}),
		);
		expect(((await answer.json()) as { surveys: unknown }).surveys).toEqual(RUNNING);
	});
});
