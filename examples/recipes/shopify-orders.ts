// src/index.ts: a Worker of your own that takes Shopify's order webhook, checks Shopify's signature, and
// sends the order on to Plovent as a conversion, with its revenue. `wrangler secret put` each of
// SHOPIFY_WEBHOOK_SECRET (the key Shopify signs your store's webhooks with) and PLOVENT_CONVERSIONS_TOKEN
// (a token on the `conversions` template); PLOVENT_HOST (your deployment's URL) in `vars`.

interface Env {
	SHOPIFY_WEBHOOK_SECRET: string;
	PLOVENT_CONVERSIONS_TOKEN: string;
	PLOVENT_HOST: string;
}

/** Of Shopify's order, as its webhook sends it, what a conversion needs. */
interface ShopifyOrder {
	id: number;
	created_at: string;
	total_price: string;
	currency: string;
	email?: string | null;
	note_attributes?: { name: string; value: string }[];
}

/** The cart attribute the storefront's tag writes: the visitor's Plovent id, hidden at checkout. */
const PLOVENT_ID = "__plovent_id";

/** Whether the body is Shopify's: its HMAC-SHA256 under the store's key, base64, checked in constant time. */
async function fromShopify(body: ArrayBuffer, signature: string | null, secret: string) {
	if (!signature || !secret) return false;
	let given: Uint8Array;
	try {
		given = Uint8Array.from(atob(signature), (char) => char.charCodeAt(0));
	} catch {
		return false;
	}
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["verify"],
	);
	return crypto.subtle.verify("HMAC", key, given, body);
}

/** An email as Plovent matches it: trimmed, lower-cased, SHA-256, hex. */
async function emailSha256(email: string): Promise<string> {
	const bytes = new TextEncoder().encode(email.trim().toLowerCase());
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		if (request.method !== "POST") return new Response("Not found", { status: 404 });
		// The raw bytes Shopify signed: never the body parsed and written again.
		const body = await request.arrayBuffer();
		if (
			!(await fromShopify(
				body,
				request.headers.get("x-shopify-hmac-sha256"),
				env.SHOPIFY_WEBHOOK_SECRET,
			))
		)
			return new Response("Not Shopify's", { status: 401 });
		const order = JSON.parse(new TextDecoder().decode(body)) as ShopifyOrder;
		const ploventId = order.note_attributes?.find((one) => one.name === PLOVENT_ID)?.value;
		const conversion = {
			// The same every time Shopify sends the order again, so Plovent counts it once.
			event_id: `shopify_order_${order.id}`,
			event: "purchase",
			timestamp: order.created_at,
			revenue: Number(order.total_price),
			currency: order.currency,
			source: "shopify",
			// Whose it is: the visitor's own id where their cart carried it, else their hashed email,
			// which Plovent matches where the project turned email matching on. The cart's attributes are
			// the shopper's to write, through the storefront's own cart API: the most one can do is credit a
			// real, paid order to another visitor's id they know, and an id is random and kept in that
			// visitor's browser alone, so in practice it is their own.
			...(ploventId
				? { plovent_id: ploventId }
				: order.email
					? { email_sha256: await emailSha256(order.email) }
					: {}),
			properties: { shopify_order_id: String(order.id) },
		};
		const answered = await fetch(`${env.PLOVENT_HOST.replace(/\/+$/u, "")}/v0/conversions`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${env.PLOVENT_CONVERSIONS_TOKEN}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(conversion),
		});
		// Plovent asks for it again with a 503, and so does this answer: Shopify sends it again, and an order
		// already taken is then a duplicate. A conversion refused for good is answered 200, as sending it
		// again won't help; a token refused is not, so Shopify keeps it until the token is right.
		if (answered.status === 503 || answered.status === 401 || answered.status === 403)
			return new Response("Plovent did not take it yet", { status: 503 });
		return new Response(null, { status: 200 });
	},
};
