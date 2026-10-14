/**
 * A Stripe source's settings as the reader takes them, its secrets put back
 * where they were, and the checks the API runs on them.
 */

import { describe, expect, it } from "vitest";
import { sourceChecks, stripeCredentialsOf } from "./kits.ts";
import { fakeStripe, stripeError, stripeList } from "./stripe.fixture.ts";
import { mergeSettings } from "./workflow.ts";

describe("a Stripe source's settings", () => {
	it("reads the key where PostHog keeps it, under `auth_method`, or flat; a blank account as none", () => {
		expect(
			stripeCredentialsOf({
				auth_method: { selection: "api_key", stripe_secret_key: "rk_live_1" },
				stripe_account_id: " ",
			}),
		).toEqual({ stripe_secret_key: "rk_live_1", stripe_account_id: null });
		expect(
			stripeCredentialsOf({ stripe_secret_key: "rk_live_2", stripe_account_id: "acct_9" }),
		).toEqual({
			stripe_secret_key: "rk_live_2",
			stripe_account_id: "acct_9",
		});
		expect(stripeCredentialsOf({})).toEqual({ stripe_secret_key: "", stripe_account_id: null });
	});

	it("puts opened secrets back where they were, nested ones beside what they were nested with", () => {
		expect(
			mergeSettings(
				{ auth_method: { selection: "api_key" }, stripe_account_id: null },
				{ auth_method: { stripe_secret_key: "rk_live_1" } },
			),
		).toEqual({
			auth_method: { selection: "api_key", stripe_secret_key: "rk_live_1" },
			stripe_account_id: null,
		});
	});
});

describe("the API's checks of a source", () => {
	const settings = (selection: string) => ({
		auth_method: { selection, stripe_secret_key: "rk_live_1" },
		stripe_account_id: null,
	});

	it("tries the key PostHog keeps under `auth_method`, on the table named or on customers", async () => {
		const stripe = fakeStripe(() => stripeList([]));
		const checks = sourceChecks({ fetch: stripe.fetch });
		expect(await checks.validate("Stripe", settings("api_key"))).toEqual({ ok: true });
		expect(await checks.validate("Stripe", settings("api_key"), "Invoice")).toEqual({ ok: true });
		expect(stripe.calls.map((call) => call.path)).toEqual(["/v1/customers", "/v1/invoices"]);
		expect(stripe.calls[0]?.headers.get("Authorization")).toBe("Bearer rk_live_1");
	});

	it("words a refused key by how the source signs in", async () => {
		const refused = fakeStripe(() =>
			stripeError(401, { type: "invalid_request_error", message: "Invalid API Key provided" }),
		);
		const checks = sourceChecks({ fetch: refused.fetch });
		expect(await checks.validate("Stripe", settings("api_key"))).toEqual({
			ok: false,
			message: expect.stringMatching(/^Stripe rejected the API key\./),
		});
		expect(await checks.validate("Stripe", settings("oauth"))).toEqual({
			ok: false,
			message: expect.stringMatching(/^Your Stripe OAuth connection has expired/),
		});
	});

	it("gives each table's reason it cannot be read", async () => {
		const stripe = fakeStripe((call) =>
			call.path === "/v1/invoices"
				? stripeError(403, { type: "invalid_request_error", message: "No access to invoices" })
				: stripeList([]),
		);
		const checks = sourceChecks({ fetch: stripe.fetch });
		expect(
			await checks.permissions("Stripe", settings("api_key"), ["Customer", "Invoice"]),
		).toEqual({ Customer: null, Invoice: "No access to invoices" });
	});

	it("refuses a source it cannot read by name, asking nothing", async () => {
		const stripe = fakeStripe(() => stripeList([]));
		const checks = sourceChecks({ fetch: stripe.fetch });
		expect(await checks.validate("Hubspot", {})).toEqual({
			ok: false,
			message: "Hubspot is not a source this deployment imports",
		});
		expect(await checks.permissions("Hubspot", {}, ["contacts"])).toEqual({ contacts: null });
		expect(stripe.calls).toEqual([]);
	});
});
