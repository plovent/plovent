/**
 * The Shopify guide's order Worker (`shopify-orders.ts`), as `guides/shopify.mdx`
 * has it: Shopify's webhook signed as Shopify signs it, base64 HMAC-SHA256 of
 * the raw body under the store's key, sent on to Plovent's own
 * `POST /v0/conversions` (`@plovent/api`'s `handleApi`, API.md §5.61, its
 * objects in memory) with a `conversions` token. The visitor's id from the
 * order's cart attribute, else their hashed email; the same order sent again
 * counted once; a body not Shopify's refused before anything is sent; and
 * Plovent's request to send again passed on to Shopify as one.
 */

import { createHash, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ApiEnv, handleApi } from "../../packages/api/src/api.ts";
import type { ConversionsDeps, ConversionWire } from "../../packages/api/src/conversions.ts";
import { MemoryTokenStore } from "../../packages/api/src/tokens.ts";
import worker from "./shopify-orders.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ADMIN = "admin-secret-for-the-shopify-recipe";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "shop", PROJECT_TOKEN: "phc_shop" };
const SHOPIFY_SECRET = "shopify-store-webhook-key";
const HOST = "https://plovent.example.com";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The deployment: its API, the conversions' objects and ingest in memory. */
async function deployment() {
	const taken = new Set<string>();
	const stored: ConversionWire[] = [];
	const emails = new Map<string, string>();
	const settings = new Map<string, string>();
	let unavailable = false;
	const deps: ConversionsDeps = {
		claim: async (project, keys) => ({
			verdicts: keys.map((key) => (taken.has(`${project}:${key}`) ? "copy" : "new")),
			settle: async (took) => {
				for (const [at, key] of keys.entries()) if (took.has(at)) taken.add(`${project}:${key}`);
			},
		}),
		match: async (project, keys) => keys.map((key) => emails.get(`${project}:${key}`) ?? null),
		emailKey: async (project, hash) => sha256(`pepper:${project}:${hash}`),
		readSettings: async (project) => settings.get(project) ?? null,
		writeSettings: async (project, body) => {
			settings.set(project, body);
			return true;
		},
		box: null,
		ingest: async (_project, events) => {
			if (unavailable) throw new Error("the stream is down");
			stored.push(...events);
			return {
				over_limit: false,
				outcomes: new Map(events.map((event) => [event.uuid, "stored"])),
			};
		},
	};
	const tokens = new MemoryTokenStore();
	const api = (request: Request) =>
		handleApi(request, ENV, {
			tokens,
			now: () => Date.now(),
			conversions: deps,
		}) as Promise<Response>;
	const call = async (path: string, token: string, body: unknown) =>
		(await api(
			new Request(`${HOST}${path}`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
		).then((response) => response.json())) as Record<string, unknown>;
	const token = (
		await call("/v0/tokens", ADMIN, { label: "shop: orders", scopes: ["conversions"] })
	).token as string;
	return {
		api,
		token,
		stored,
		/** An email the project's identified people set, as ingest's index keeps it. */
		identified: (email: string, distinctId: string) =>
			emails.set(`shop:${sha256(`pepper:shop:${sha256(email.trim().toLowerCase())}`)}`, distinctId),
		emailMatch: () =>
			api(
				new Request(`${HOST}/v0/conversions/settings`, {
					method: "PATCH",
					headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
					body: JSON.stringify({ email_match: true }),
				}),
			),
		down: (is: boolean) => {
			unavailable = is;
		},
	};
}

/** An order as Shopify's `orders/paid` webhook sends it, signed as Shopify signs it. */
function webhook(order: Record<string, unknown>, secret = SHOPIFY_SECRET) {
	const body = JSON.stringify({
		id: 5934281257218,
		admin_graphql_api_id: "gid://shopify/Order/5934281257218",
		created_at: "2026-11-18T09:30:00-05:00",
		total_price: "49.50",
		current_total_price: "49.50",
		currency: "EUR",
		presentment_currency: "EUR",
		email: "Jon@Example.com ",
		note_attributes: [],
		...order,
	});
	return new Request("https://orders.example.workers.dev/", {
		method: "POST",
		body,
		headers: {
			"content-type": "application/json",
			"x-shopify-topic": "orders/paid",
			"x-shopify-hmac-sha256": createHmac("sha256", secret).update(body).digest("base64"),
			"x-shopify-shop-domain": "shop.myshopify.com",
		},
	});
}

const env = (token: string) => ({
	SHOPIFY_WEBHOOK_SECRET: SHOPIFY_SECRET,
	PLOVENT_CONVERSIONS_TOKEN: token,
	PLOVENT_HOST: HOST,
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("the Shopify order Worker", () => {
	it("sends a paid order as the visitor's conversion, with its revenue, once however often Shopify sends it", async () => {
		const plovent = await deployment();
		vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
			plovent.api(new Request(input, init)),
		);
		const visitor = "0192e1a0-5b7c-7d3e-8f50-6b7c8d9e0f1a";
		const order = { note_attributes: [{ name: "__plovent_id", value: visitor }] };
		expect((await worker.fetch(webhook(order), env(plovent.token))).status).toBe(200);
		expect((await worker.fetch(webhook(order), env(plovent.token))).status).toBe(200);
		expect(plovent.stored).toHaveLength(1);
		const [event] = plovent.stored;
		expect(event).toMatchObject({ event: "purchase", distinct_id: visitor });
		expect(event?.properties).toMatchObject({
			revenue: 49.5,
			currency: "EUR",
			$conversion_event_id: "shopify_order_5934281257218",
			$conversion_source: "shopify",
			$conversion_matched_by: "plovent_id",
			shopify_order_id: "5934281257218",
		});
	});

	it("matches an order without the cart attribute by its hashed email, where the project matches emails", async () => {
		const plovent = await deployment();
		vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
			plovent.api(new Request(input, init)),
		);
		expect((await plovent.emailMatch()).status).toBe(200);
		plovent.identified("jon@example.com", "user_381");
		expect((await worker.fetch(webhook({}), env(plovent.token))).status).toBe(200);
		expect(plovent.stored[0]).toMatchObject({ distinct_id: "user_381" });
		expect(plovent.stored[0]?.properties).toMatchObject({ $conversion_matched_by: "email" });
	});

	it("refuses a body not signed with the store's key, sending nothing", async () => {
		const sent = vi.fn();
		vi.stubGlobal("fetch", sent);
		for (const request of [
			webhook({}, "another-key"),
			new Request("https://orders.example.workers.dev/", { method: "POST", body: "{}" }),
		])
			expect((await worker.fetch(request, env("prc_x"))).status).toBe(401);
		// Signed, then changed: the signature is of the bytes Shopify sent.
		const signed = webhook({});
		const tampered = new Request(signed.url, {
			method: "POST",
			headers: signed.headers,
			body: (await signed.text()).replace("49.50", "4950.00"),
		});
		expect((await worker.fetch(tampered, env("prc_x"))).status).toBe(401);
		expect(sent).not.toHaveBeenCalled();
	});

	it("asks Shopify to send it again where Plovent did, or refused the token", async () => {
		const plovent = await deployment();
		vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
			plovent.api(new Request(input, init)),
		);
		plovent.down(true);
		const order = { note_attributes: [{ name: "__plovent_id", value: "v" }] };
		expect((await worker.fetch(webhook(order), env(plovent.token))).status).toBe(503);
		plovent.down(false);
		expect((await worker.fetch(webhook(order), env("prc_not_a_token"))).status).toBe(503);
		expect((await worker.fetch(webhook(order), env(plovent.token))).status).toBe(200);
		expect(plovent.stored).toHaveLength(1);
	});
});

describe("the guides", () => {
	it("show each recipe's files exactly as they are tested", async () => {
		const read = (path: string) => readFile(join(HERE, path), "utf8");
		const guide = (name: string) => read(`../../apps/site/content/docs/guides/${name}.mdx`);
		const shown: Array<[string, string]> = [
			["shopify", "shopify-orders.ts"],
			["server-flags", "plovent.ts"],
			["server-flags", "plovent.server.ts"],
			["server-flags", "plovent.client.ts"],
			["server-flags", "plovent-react.tsx"],
			["vercel-flags", "plovent-adapter.ts"],
		];
		for (const [name, file] of shown)
			expect(await guide(name), file).toContain((await read(file)).trim());
	});
});
