/**
 * A form's submission handed to the deployment (API.md §5.65): believed
 * through the `Site` entrypoint as the site's own request, or from a trusted
 * proxy for its own project with the visitor its headers name; refused from
 * anyone else, whose honeypot and Turnstile verdicts would be its own.
 */

import { secretBox } from "@plovent/destinations";
import { type FormsDeps, SqlFormStore } from "@plovent/api";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../../packages/destinations/src/sql.fixture.ts";
import { formIntake } from "./form-intake.ts";
import { CLIENT_IP_HEADER, fromTheInternet, PROXIED_HEADER, PROXY_HEADER } from "./proxied.ts";

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i)));
const NOW = Date.parse("2026-11-18T12:00:00Z");

async function forms() {
	const store = new SqlFormStore(nodeSql());
	await store.putForm(
		{
			id: "contact",
			name: "Contact",
			enabled: true,
			turnstile: "auto",
			agents: "any",
			retention_days: 90,
			spam_retention_days: 30,
			redirect: null,
			fields: null,
			unredacted_fields: [],
			created_at: NOW,
			created_by: "t",
			updated_at: NOW,
		},
		null,
	);
	const deps: FormsDeps = { store: () => store, box: await secretBox(KEY), emailKey: null };
	return { store, deps };
}

const wire = (visitor: Record<string, unknown> = {}) =>
	JSON.stringify({
		api_key: "phc_shop",
		form: "contact",
		id: "00000000-0000-4000-8000-000000000001",
		agent: false,
		fields: { name: "Ada" },
		checks: { honeypot: false, turnstile: "passed" },
		visitor: { address: "203.0.113.9", country: "DE", ...visitor },
		page: {},
	});

const projects = async (token: string) => (token === "phc_shop" ? "shop" : null);

const intake = (headers: Record<string, string> = {}, body = wire()) =>
	new Request("https://deployment.invalid/posthog/form", {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body,
	});

describe("a submission handed to the deployment", () => {
	it("is taken from the site's own Worker through its binding, the visitor its word", async () => {
		const { store, deps } = await forms();
		const answered = await formIntake(intake(), deps, { bound: true, project: projects, now: NOW });
		expect(answered.status).toBe(200);
		expect(await answered.json()).toMatchObject({ status: "accepted", record: true });
		expect((await store.getSubmission("00000000-0000-4000-8000-000000000001"))?.meta).toMatchObject(
			{
				country: "DE",
			},
		);
	});

	it("is refused from anyone else, and for no project's token", async () => {
		const { store, deps } = await forms();
		const internet = await formIntake(intake(), deps, {
			bound: false,
			project: projects,
			now: NOW,
		});
		expect(internet.status).toBe(403);
		expect(await internet.json()).toMatchObject({ code: "not_the_site" });
		const nobody = await formIntake(intake({}, wire().replace("phc_shop", "phc_nobody")), deps, {
			bound: true,
			project: projects,
			now: NOW,
		});
		expect(nobody.status).toBe(401);
		expect(
			(await formIntake(intake({}, "{"), deps, { bound: true, project: projects })).status,
		).toBe(400);
		expect(await store.counts()).toEqual([]);
		expect((await formIntake(intake(), undefined, { bound: true, project: projects })).status).toBe(
			404,
		);
	});

	it("from a trusted proxy is taken for its own project, its visitor the one its headers name", async () => {
		const { store, deps } = await forms();
		const proxied = (secretProject: string) =>
			fromTheInternet(
				intake(
					{
						[PROXY_HEADER]: "phx_secret",
						[CLIENT_IP_HEADER]: "198.51.100.4",
						[PROXIED_HEADER]: encodeURIComponent(JSON.stringify({ country: "FR" })),
					},
					wire({ address: "1.1.1.1", country: "US" }),
				),
				async () => ({ project: secretProject }),
			);
		const other = await proxied("blog");
		if (!(other instanceof Request)) throw new Error("not taken");
		expect(
			(await formIntake(other, deps, { bound: false, project: projects, now: NOW })).status,
		).toBe(403);
		const own = await proxied("shop");
		if (!(own instanceof Request)) throw new Error("not taken");
		const answered = await formIntake(own, deps, { bound: false, project: projects, now: NOW });
		expect(answered.status).toBe(200);
		expect((await store.getSubmission("00000000-0000-4000-8000-000000000001"))?.meta).toMatchObject(
			{
				country: "FR",
			},
		);
	});
});
