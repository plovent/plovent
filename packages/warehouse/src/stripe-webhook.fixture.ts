/**
 * A stand-in for Stripe's API, as webhooks' tests need it: objects read back
 * by id as they are now (`GET /v1/<list>/{id}`), 404 `resource_missing` for
 * one it never had or no longer has, an invoice embedding ten lines and
 * paging the rest (`/v1/invoices/{id}/lines`), and webhook endpoints made,
 * read, changed and deleted, an idempotency key answered as Stripe answers
 * it. Every request is kept, at the clock's time, for a test to count.
 */

/** A request as the stand-in saw it. */
export interface StripeRequest {
	method: string;
	path: string;
	query: URLSearchParams;
	form: Record<string, unknown>;
	headers: Headers;
	/** The test clock's time, in milliseconds. */
	at: number;
}

/** A refusal to answer with instead, for the requests it matches, as many times as asked. */
interface Refusal {
	method: string;
	path: RegExp;
	status: number;
	body: unknown;
	times: number;
}

/** Stripe's form encoding read back: `a[0]=x&a[1]=y` as `{a: [x, y]}`, `a[b]=x` as `{a: {b: x}}`. */
export function parseStripeForm(text: string): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of new URLSearchParams(text)) {
		const match = /^([^[]+)((?:\[[^\]]*\])*)$/.exec(key);
		if (!match) continue;
		const path = [
			match[1] as string,
			...[...(match[2] ?? "").matchAll(/\[([^\]]*)\]/g)].map((m) => m[1] as string),
		];
		let here: Record<string, unknown> = out;
		for (const [index, part] of path.entries()) {
			const last = index === path.length - 1;
			const next = path[index + 1];
			if (last) {
				here[part] = value;
			} else {
				const container = here[part] ?? (next !== undefined && /^\d*$/.test(next) ? [] : {});
				here[part] = container;
				here = container as Record<string, unknown>;
			}
		}
	}
	// Arrays filled by index come back as arrays.
	const fix = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(fix);
		if (value && typeof value === "object") {
			return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fix(v)]));
		}
		return value;
	};
	return fix(out) as Record<string, unknown>;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", "request-id": "req_test", ...headers },
	});

const missing = (kind: string, id: string) =>
	json(404, {
		error: {
			type: "invalid_request_error",
			code: "resource_missing",
			message: `No such ${kind}: '${id}'`,
			param: "id",
		},
	});

/** A stand-in Stripe over a test clock. */
export function fakeStripe(clock: { now: () => number } = { now: () => Date.now() }) {
	/** Objects by the path they are read at: `/v1/invoices/in_1`. */
	const objects = new Map<string, Record<string, unknown>>();
	const requests: StripeRequest[] = [];
	const refusals: Refusal[] = [];
	const endpoints = new Map<string, Record<string, unknown>>();
	const idempotent = new Map<string, Response>();
	/** The lists answered empty rather than unknown, where they hold nothing yet. */
	const lists = new Set<string>([
		"/v1/charges",
		"/v1/customers",
		"/v1/invoices",
		"/v1/subscriptions",
		"/v1/reviews",
		"/v1/refunds",
		"/v1/disputes",
	]);
	let made = 0;

	/** An invoice as a retrieve embeds it: ten lines at most, and whether there are more. */
	const embedded = (invoice: Record<string, unknown>) => {
		const lines = invoice.lines as { data?: unknown[] } | undefined;
		const data = Array.isArray(lines?.data) ? lines.data : null;
		if (data === null) return invoice;
		return {
			...invoice,
			lines: {
				object: "list",
				data: data.slice(0, 10),
				has_more: data.length > 10,
				url: `/v1/invoices/${String(invoice.id)}/lines`,
			},
		};
	};

	const answer = async (
		method: string,
		url: URL,
		form: Record<string, unknown>,
		headers: Headers,
	) => {
		const path = url.pathname;
		const refusal = refusals.find(
			(one) => one.times > 0 && one.method === method && one.path.test(path),
		);
		if (refusal) {
			refusal.times -= 1;
			return json(refusal.status, refusal.body);
		}
		// Webhook endpoints.
		if (path === "/v1/webhook_endpoints" && method === "POST") {
			const key = headers.get("idempotency-key");
			if (key && idempotent.has(key)) return (idempotent.get(key) as Response).clone();
			made += 1;
			const endpoint = {
				id: `we_${made}`,
				object: "webhook_endpoint",
				url: form.url,
				enabled_events: form.enabled_events,
				description: form.description ?? null,
				api_version: form.api_version ?? null,
				status: "enabled",
				created: Math.floor(clock.now() / 1000),
				livemode: false,
			};
			endpoints.set(endpoint.id, endpoint);
			const response = json(200, { ...endpoint, secret: `whsec_made_${made}` });
			if (key) idempotent.set(key, response.clone());
			return response;
		}
		const endpointMatch = /^\/v1\/webhook_endpoints\/([^/]+)$/.exec(path);
		if (endpointMatch) {
			const id = decodeURIComponent(endpointMatch[1] as string);
			const endpoint = endpoints.get(id);
			if (!endpoint) return missing("webhook endpoint", id);
			if (method === "GET") return json(200, endpoint);
			if (method === "POST") {
				if (form.enabled_events !== undefined) endpoint.enabled_events = form.enabled_events;
				return json(200, endpoint);
			}
			if (method === "DELETE") {
				endpoints.delete(id);
				return json(200, { id, object: "webhook_endpoint", deleted: true });
			}
		}
		// An invoice's lines, a page at a time.
		const linesMatch = /^\/v1\/invoices\/([^/]+)\/lines$/.exec(path);
		if (linesMatch && method === "GET") {
			const id = decodeURIComponent(linesMatch[1] as string);
			const invoice = objects.get(`/v1/invoices/${id}`);
			if (!invoice) return missing("invoice", id);
			const data = ((invoice.lines as { data?: Record<string, unknown>[] } | undefined)?.data ??
				[]) as Record<string, unknown>[];
			const limit = Number(url.searchParams.get("limit") ?? 10);
			const after = url.searchParams.get("starting_after");
			const from = after === null ? 0 : data.findIndex((line) => line.id === after) + 1;
			const page = data.slice(from, from + limit);
			return json(200, {
				object: "list",
				data: page,
				has_more: from + limit < data.length,
				url: `/v1/invoices/${id}/lines`,
			});
		}
		// An object, by id.
		if (method === "GET" && objects.has(path)) {
			const object = objects.get(path) as Record<string, unknown>;
			return json(200, path.startsWith("/v1/invoices/") ? embedded(object) : object);
		}
		// A list, newest first, as a list reader pages it: what it would not list left out.
		const listed = [...objects.entries()]
			.filter(([key]) => key.startsWith(`${path}/`) && !key.slice(path.length + 1).includes("/"))
			.map(([, object]) => object)
			.filter((object) => object.deleted !== true)
			.filter((object) => !(path === "/v1/reviews" && object.open !== true));
		if (method === "GET" && (listed.length > 0 || lists.has(path))) {
			const sorted = listed.sort(
				(a, b) =>
					Number(b.created ?? 0) - Number(a.created ?? 0) ||
					String(b.id).localeCompare(String(a.id)),
			);
			const limit = Number(url.searchParams.get("limit") ?? 10);
			const after = url.searchParams.get("starting_after");
			const from = after === null ? 0 : sorted.findIndex((one) => one.id === after) + 1;
			const page = sorted.slice(from, from + limit);
			return json(200, {
				object: "list",
				data: path === "/v1/invoices" ? page.map(embedded) : page,
				has_more: from + limit < sorted.length,
				url: path,
			});
		}
		if (method === "GET") {
			return missing(path.split("/")[2] ?? "object", path.split("/").pop() ?? "");
		}
		return json(404, {
			error: {
				type: "invalid_request_error",
				message: `Unrecognized request URL (${method}: ${path})`,
			},
		});
	};

	const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(
			typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
		);
		const method = (init?.method ?? "GET").toUpperCase();
		const headers = new Headers(init?.headers);
		const form = typeof init?.body === "string" ? parseStripeForm(init.body) : {};
		requests.push({
			method,
			path: url.pathname,
			query: url.searchParams,
			form,
			headers,
			at: clock.now(),
		});
		return answer(method, url, form, headers);
	}) as typeof globalThis.fetch;

	return {
		fetch,
		requests,
		endpoints,
		/** An object as Stripe has it now, at the path it is read at. */
		put(path: string, object: Record<string, unknown>) {
			objects.set(path, structuredClone(object));
		},
		/** An object Stripe no longer has: 404 from now on. */
		remove(path: string) {
			objects.delete(path);
		},
		/** Refuse requests whose path matches, `times` times. */
		refuse(
			method: string,
			path: RegExp,
			status: number,
			body: unknown,
			times = Number.POSITIVE_INFINITY,
		) {
			refusals.push({ method, path, status, body, times });
		},
		/** The requests of a method whose path matches. */
		asked(method: string, path: RegExp) {
			return requests.filter((one) => one.method === method && path.test(one.path));
		},
	};
}

export type FakeStripe = ReturnType<typeof fakeStripe>;
