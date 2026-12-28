// Forms (API.md §5.65): a site's Worker hands
// over a submission; the deployment holds it to its form, its rate and its
// checks, keeps it sealed, apart where it is spam, for its form's days, and
// tells only the form's own destinations, which the forms API alone makes;
// what people wrote is read with `form_submission:read` by name, exported,
// moved, deleted and erased by address; a destination's email goes only to
// an address its link confirmed.

import {
	consume,
	type DestinationMessage,
	internalEvents,
	openFormValues,
	type QueuedMessage,
	secretBox,
	SqlDestinations,
	type StoredHogFunction,
} from "@plovent/destinations";
import { MemoryFlagStore } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type ApiEnv, handleApi } from "./api.ts";
import {
	addressKey,
	contentSpam,
	FORM_LIMITS,
	formEmailKeyer,
	type FormsDeps,
	REDACTED,
	redactedText,
	sensitiveName,
	sensitiveValue,
	takeSubmission,
} from "./forms.ts";
import { SqlFormStore } from "./formstore.ts";
import { MemoryTokenStore } from "./tokens.ts";

type Json = Record<string, unknown>;

const ADMIN = "admin-secret-for-tests";
const NOW = Date.parse("2026-11-18T12:00:00Z");
const DAY = 86_400_000;
const ENV: ApiEnv = {
	ADMIN_TOKEN: ADMIN,
	PROJECT_ID: "shop",
	PROJECT_TOKEN: "phc_shop",
	PUBLIC_URL: "https://plovent.example",
};
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 7)));

let ids = 0;
const nextId = () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`;

async function setup(options: { boxed?: boolean; email?: boolean } = {}) {
	const sql = nodeSql();
	const store = new SqlFormStore(sql);
	const flags = new MemoryFlagStore();
	const tokens = new MemoryTokenStore();
	const clock = { now: NOW };
	const box = options.boxed === false ? null : await secretBox(KEY);
	const queued: DestinationMessage[] = [];
	const emails: { to: unknown; text?: string; subject: string }[] = [];
	const email =
		options.email === false
			? undefined
			: {
					from: { email: "forms@plovent.example", name: "" },
					send: async (message: { to: unknown; text?: string; subject: string }) => {
						emails.push(message);
						return { messageId: "m1" };
					},
				};
	const events = internalEvents({
		functions: async () => (await flags.listHogFunctions()) as unknown as StoredHogFunction[],
		send: async (messages) => void queued.push(...messages),
		project: () => ({ name: "Shop", siteUrl: "https://plovent.example" }),
		now: () => clock.now,
	});
	const deps: FormsDeps = {
		store: () => store,
		box,
		emailKey: box ? formEmailKeyer(KEY) : null,
		internal: (project, event) => events.emit(project, event, { once: true }),
		...(email ? { email: email as unknown as NonNullable<FormsDeps["email"]> } : {}),
	};
	const destinations = new SqlDestinations(nodeSql(), () => clock.now);
	const call = async (method: string, path: string, body?: unknown, token = ADMIN) => {
		const response = await handleApi(
			new Request(`https://plovent.example${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			{
				tokens,
				flags,
				now: () => clock.now,
				forms: deps,
				destinations: {
					object: destinations,
					box,
					fetch: async () => new Response("{}"),
					...(email ? { email: email as never } : {}),
				},
			},
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		const json = response.headers.get("content-type")?.includes("json");
		return {
			status: response.status,
			headers: response.headers,
			text,
			body: (json && text ? JSON.parse(text) : {}) as Json,
		};
	};
	const issue = async (scopes: string[], fullAccess = false) => {
		const made = await call("POST", "/v0/tokens", {
			label: "t",
			scopes,
			full_access: fullAccess,
		});
		if (made.status !== 201) throw new Error(JSON.stringify(made.body));
		return made.body.token as string;
	};
	/** What a site's Worker hands over. */
	const submit = async (fields: Json, wire: Json = {}) => {
		const id = (wire.id as string | undefined) ?? nextId();
		const response = await takeSubmission(
			deps,
			"shop",
			{
				form: "contact",
				id,
				agent: false,
				fields,
				checks: { honeypot: false, turnstile: "passed" },
				visitor: { distinct_id: "visitor-1", address: "203.0.113.9", country: "DE" },
				page: { url: "https://shop.example/contact" },
				...wire,
			},
			clock.now,
		);
		return {
			status: response.status,
			headers: response.headers,
			body: (await response.json()) as Json,
			id,
		};
	};
	return { call, issue, submit, store, sql, flags, clock, queued, emails, deps };
}

const CONTACT = { id: "contact", name: "Contact" };

describe("a form's definition (§5.65)", () => {
	it("is made, read with its counts and changed; a sensitive one and the API's own ids refused", async () => {
		const p = await setup();
		const made = await p.call("POST", "/v0/forms", { ...CONTACT, redirect: "/thanks" });
		expect(made.status, made.text).toBe(201);
		expect(made.body).toMatchObject({
			id: "contact",
			action: "/_p/f/contact",
			agent_action: "/_p/f/contact/agent",
			turnstile: "auto",
			turnstile_seen_at: null,
			agents: "signed",
			retention_days: 90,
			spam_retention_days: 30,
			redirect: "/thanks",
		});
		expect((await p.call("POST", "/v0/forms", CONTACT)).status).toBe(409);
		const sensitive = await p.call("POST", "/v0/forms", { id: "intake", sensitive: true });
		expect(sensitive.status).toBe(422);
		expect(sensitive.body.code).toBe("sensitive_form");
		for (const id of ["submissions", "Contact", "a/b", ""])
			expect((await p.call("POST", "/v0/forms", { id })).status, id).toBe(400);
		expect(
			(await p.call("POST", "/v0/forms", { id: "x", redirect: "//evil.example" })).status,
		).toBe(400);
		const changed = await p.call("PATCH", "/v0/forms/contact", {
			agents: "off",
			retention_days: 7,
		});
		expect(changed.body).toMatchObject({ agents: "off", agent_action: null, retention_days: 7 });
		await p.submit({ name: "Ada" });
		const listed = await p.call("GET", "/v0/forms");
		expect(listed.body).toMatchObject({
			encryption: true,
			results: [{ id: "contact", submissions: { inbox: 1, spam: 0, agent: 0 } }],
		});
	});

	it("keeps the layout it is drawn by, its questions always among the fields kept", async () => {
		const p = await setup();
		const layout = {
			blocks: [
				{ type: "heading", text: "Say hello" },
				{ type: "email", name: "email", label: "Your email", required: true },
				{ type: "radio", name: "size", label: "Size", options: ["Small", " Large "] },
			],
		};
		const made = await p.call("POST", "/v0/forms", {
			...CONTACT,
			layout,
			success_message: "  You're on the list.  ",
		});
		expect(made.status, made.text).toBe(201);
		expect(made.body.success_message).toBe("You're on the list.");
		expect(made.body.fields).toEqual(["email", "size"]);
		expect((await p.submit({ email: "ada@example.com", size: "Small" })).body.confirmation).toBe(
			true,
		);
		expect(made.body.layout).toEqual({
			blocks: [
				{ type: "heading", text: "Say hello" },
				{
					type: "email",
					name: "email",
					label: "Your email",
					required: true,
					placeholder: null,
					help: null,
					options: null,
				},
				{
					type: "radio",
					name: "size",
					label: "Size",
					required: false,
					placeholder: null,
					help: null,
					options: ["Small", "Large"],
				},
			],
			button: "Send",
		});
		const patch = (body: Json) => p.call("PATCH", "/v0/forms/contact", body);
		expect((await patch({ success_message: "x".repeat(201) })).body.attr).toBe("success_message");
		expect((await patch({ success_message: null })).body.success_message).toBeNull();
		// A field its page sends beside the layout's is kept too; one of the layout's is never dropped.
		expect((await patch({ fields: ["email", "size", "source"] })).status).toBe(200);
		expect((await patch({ fields: ["email"] })).body.attr).toBe("fields");
		expect((await patch({ enabled: false })).body.fields).toEqual(["email", "size", "source"]);
		expect((await patch({ layout, fields: null })).body.fields).toBeNull();
		expect((await patch({ layout: null, fields: ["email"] })).body).toMatchObject({
			layout: null,
			fields: ["email"],
		});
		const question = { type: "text", name: "a", label: "A" };
		for (const [blocks, attr] of [
			[[question, question], "layout.blocks[1].name"],
			[[{ ...question, name: "_gotcha" }], "layout.blocks[0].name"],
			[[{ ...question, label: " " }], "layout.blocks[0].label"],
			[[{ ...question, type: "file" }], "layout.blocks[0].type"],
			[[{ ...question, type: "select" }], "layout.blocks[0].options"],
			[[{ ...question, options: ["b"] }], "layout.blocks[0].options"],
			[[{ ...question, html: "<b>" }], "layout.blocks[0].html"],
		] as const) {
			const refused = await patch({ layout: { blocks } });
			expect([refused.status, refused.body.attr]).toEqual([400, attr]);
		}
	});

	it("is an agent's to build, but what people wrote is read only with form_submission:read by name", async () => {
		const p = await setup();
		const agent = await p.issue(["agent"]);
		expect((await p.call("POST", "/v0/forms", CONTACT, agent)).status).toBe(201);
		expect((await p.call("GET", "/v0/forms", undefined, agent)).status).toBe(200);
		await p.submit({ name: "Ada" });
		expect((await p.call("GET", "/v0/forms/submissions", undefined, agent)).status).toBe(403);
		expect((await p.call("GET", "/v0/forms/export?form=contact", undefined, agent)).status).toBe(
			403,
		);
		expect(
			(
				await p.call(
					"POST",
					"/v0/forms/contact/destinations",
					{ type: "webhook", webhook_url: "https://h.example/a" },
					agent,
				)
			).status,
		).toBe(403);
		// A limited `*` is no reader of it; the scope by name is.
		const everything = await p.issue(["*"], false);
		expect((await p.call("GET", "/v0/forms/submissions", undefined, everything)).status).toBe(403);
		const reader = await p.issue(["form_submission:read"]);
		const read = await p.call("GET", "/v0/forms/submissions", undefined, reader);
		expect(read.status, read.text).toBe(200);
		expect((read.body.results as Json[])[0]?.values).toEqual({ name: "Ada" });
		// Full access holds it with everything.
		expect((await p.call("GET", "/v0/forms/submissions")).status).toBe(200);
		// Reading is no writing: marking, deleting, and where it is sent ask `form:write` beside it.
		const id = (read.body.results as Json[])[0]?.id as string;
		const writes: [string, string, Json?][] = [
			["PATCH", `/v0/forms/submissions/${id}`, { spam: true }],
			["DELETE", `/v0/forms/submissions/${id}`],
			["POST", "/v0/forms/addresses", { email: "a@shop.example" }],
			[
				"POST",
				"/v0/forms/contact/destinations",
				{ type: "webhook", webhook_url: "https://h.example/a" },
			],
			["DELETE", "/v0/forms/contact"],
		];
		for (const [method, path, body] of writes)
			expect((await p.call(method, path, body, reader)).status, `${method} ${path}`).toBe(403);
		const writer = await p.issue(["form_submission:read", "form:write"]);
		const marked = await p.call("PATCH", `/v0/forms/submissions/${id}`, { spam: true }, writer);
		expect(marked.status, marked.text).toBe(200);
	});
});

describe("a submission taken (§5.65)", () => {
	it("never confirms discarded answers from an older published layout", async () => {
		const p = await setup();
		const layout = (name: string) => ({
			blocks: [
				{ type: "email", name, label: "Email" },
				{ type: "text", name: "name", label: "Name" },
			],
		});
		expect(
			(await p.call("POST", "/v0/forms", { ...CONTACT, layout: layout("email") })).status,
		).toBe(201);
		expect(
			(await p.call("PATCH", "/v0/forms/contact", { layout: layout("work_email") })).status,
		).toBe(200);
		for (const fields of [
			{ email: "ada@example.com" },
			{ email: "ada@example.com", name: "Ada" },
		]) {
			expect(await p.submit(fields)).toMatchObject({ status: 400, body: { code: "form_changed" } });
		}
		expect(p.sql.exec("SELECT * FROM submissions").toArray()).toHaveLength(0);
		expect((await p.submit({ work_email: "ada@example.com" })).body).toMatchObject({
			status: "accepted",
			confirmation: true,
			fields: ["work_email"],
		});
	});
	it("checks required, typed and choice answers before saving", async () => {
		const p = await setup();
		const blocks = [
			{ type: "email", name: "email", label: "Email", required: true },
			{ type: "checkboxes", name: "choices", label: "Choices", options: ["A", "B"] },
			{ type: "date", name: "day", label: "Day" },
		];
		expect((await p.call("POST", "/v0/forms", { ...CONTACT, layout: { blocks } })).status).toBe(
			201,
		);
		const email = "ada@example.com";
		for (const fields of [
			{},
			{ email: " " },
			{ email: "bad" },
			{ email: [email, email] },
			{ email, choices: ["A", "C"] },
			{ email, day: "2025-02-29" },
		])
			expect((await p.submit(fields)).status).toBe(400);
		expect((await p.submit({ email, choices: ["A", "B"], day: "2024-02-29" })).body.status).toBe(
			"accepted",
		);
	});
	it("is kept sealed, told to the form's destinations with its values, and recorded by the Worker", async () => {
		const p = await setup();
		await p.call("POST", "/v0/forms", CONTACT);
		const taken = await p.submit({ name: "Ada", email: "Ada@Example.com", message: "Hello" });
		expect(taken.status).toBe(200);
		expect(taken.body).toMatchObject({
			status: "accepted",
			record: true,
			form_name: "Contact",
			confirmation: false,
			fields: ["name", "email", "message"],
			redirect: null,
		});
		// At rest: names, never values.
		const raw = JSON.stringify(p.sql.exec("SELECT * FROM submissions").toArray());
		expect(raw).toContain("message");
		expect(raw).not.toContain("Hello");
		expect(raw).not.toContain("example.com");
		const row = (await p.call("GET", `/v0/forms/submissions/${taken.id}`)).body;
		expect(row).toMatchObject({
			form: "contact",
			spam: null,
			agent: false,
			distinct_id: "visitor-1",
			values: { name: "Ada", email: "Ada@Example.com", message: "Hello" },
			meta: { page_url: "https://shop.example/contact", country: "DE", turnstile: "passed" },
		});
		expect(Date.parse(row.expires_at as string) - NOW).toBe(90 * DAY);
	});

	it("waits in the destinations queue with what people wrote sealed, opened only as it is sent", async () => {
		const p = await setup();
		await p.call("POST", "/v0/forms", CONTACT);
		await p.call("POST", "/v0/forms/contact/destinations", {
			type: "webhook",
			webhook_url: "https://hooks.example/f",
		});
		await p.submit({ name: "Ada Lovelace", email: "ada@example.com", message: "Hello there" });
		const queued = JSON.stringify(p.queued);
		for (const value of ["Ada Lovelace", "ada@example.com", "Hello there"])
			expect(queued).not.toContain(value);
		const message = p.queued.find((one) => one.kind === "invocation");
		const properties =
			(message?.kind === "invocation" ? message.globals?.event.properties : {}) ?? {};
		expect(properties).toMatchObject({ form_id: "contact", submitted_by: "a visitor" });
		const box = await secretBox(KEY);
		expect(
			await openFormValues(box, "shop", "$form_submission", properties as Record<string, unknown>),
		).toMatchObject({
			fields: { name: "Ada Lovelace", email: "ada@example.com", message: "Hello there" },
		});
		// Bound to its project and submission: moved elsewhere, it opens to nothing.
		await expect(
			openFormValues(box, "other", "$form_submission", properties as Record<string, unknown>),
		).rejects.toThrow();
		await expect(
			openFormValues(null, "shop", "$form_submission", properties as Record<string, unknown>),
		).rejects.toThrow();
	});

	it("is spam by honeypot, Turnstile or content: kept apart for 30 days, never told nor recorded", async () => {
		const p = await setup();
		await p.call("POST", "/v0/forms", CONTACT);
		await p.call("POST", "/v0/forms", { id: "strict", turnstile: "required" });
		await p.call("POST", "/v0/forms", { id: "open", turnstile: "off" });
		// Each form told somewhere, so spam reaching a destination would be seen.
		for (const form of ["contact", "strict", "open"])
			await p.call("POST", `/v0/forms/${form}/destinations`, {
				type: "webhook",
				webhook_url: "https://hooks.example/f",
			});
		const cases: [Json, Json, string | null][] = [
			[{ name: "bot" }, { checks: { honeypot: true, turnstile: "passed" } }, "honeypot"],
			[{ name: "x" }, { checks: { honeypot: false, turnstile: "failed" } }, "turnstile"],
			[{ name: "x" }, { checks: { honeypot: false, turnstile: "missing" } }, "turnstile"],
			// No secret at the Worker: unchecked, which `auto` takes.
			[{ name: "x" }, { checks: { honeypot: false, turnstile: "unchecked" } }, null],
			[
				{ name: "x" },
				{ form: "strict", checks: { honeypot: false, turnstile: "unchecked" } },
				"turnstile",
			],
			[{ name: "x" }, { form: "open", checks: { honeypot: false, turnstile: "missing" } }, null],
			[
				{ m: "see https://a.example https://b.example https://c.example https://d.example" },
				{},
				"content",
			],
			[{ m: "[url=https://a.example]cheap[/url]" }, {}, "content"],
		];
		for (const [fields, wire, spam] of cases) {
			const told = p.queued.length;
			const answered = await p.submit(fields, wire);
			expect(answered.body.status, JSON.stringify(wire)).toBe(spam ? "spam" : "accepted");
			expect(answered.body.record).toBe(spam === null);
			if (spam) {
				expect(answered.body.spam).toBe(spam);
				const row = await p.store.getSubmission(answered.id);
				expect(row?.spam).toBe(spam);
				expect((row?.expires_at ?? 0) - NOW).toBe(30 * DAY);
				expect(p.queued.length).toBe(told);
			}
		}
		const spam = await p.call("GET", "/v0/forms/submissions?view=spam&limit=2");
		expect((spam.body.results as Json[]).length).toBe(2);
		const page2 = await p.call(
			"GET",
			`/v0/forms/submissions?view=spam&limit=2&before=${spam.body.next as string}`,
		);
		expect((page2.body.results as Json[]).length).toBe(2);
		const inbox = await p.call("GET", "/v0/forms/submissions");
		expect((inbox.body.results as Json[]).length).toBe(2);
	});

	it("taken again by its id is a duplicate: kept and told once", async () => {
		const p = await setup();
		await p.call("POST", "/v0/forms", CONTACT);
		const fn = await p.call("POST", "/v0/forms/contact/destinations", {
			type: "webhook",
			webhook_url: "https://hooks.example/f",
		});
		expect(fn.status, fn.text).toBe(201);
		const first = await p.submit({ name: "Ada" });
		const again = await p.submit({ name: "Ada" }, { id: first.id });
		expect(again.body).toMatchObject({ status: "duplicate", record: false });
		expect(p.queued.filter((message) => message.kind === "invocation")).toHaveLength(1);
		expect((await p.store.counts())[0]?.count).toBe(1);
	});

	it("holds each address and form to its rate, keeping nothing over it, an agent's tighter", async () => {
		const p = await setup();
		await p.call("POST", "/v0/forms", CONTACT);
		for (let n = 0; n < FORM_LIMITS.visitor.max; n++)
			expect((await p.submit({ n: String(n) })).status).toBe(200);
		const over = await p.submit({ n: "over" });
		expect(over.status).toBe(429);
		expect(over.body.code).toBe("rate_limited");
		expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
		expect(await p.store.getSubmission(over.id)).toBeNull();
		// Another address is its own; an IPv6 address by its /48, which one machine walks through.
		for (let n = 0; n < FORM_LIMITS.visitor.max; n++)
			expect(
				(await p.submit({ n: `v6-${n}` }, { visitor: { address: `2001:db8:1:2::${n + 1}` } }))
					.status,
			).toBe(200);
		expect(
			(await p.submit({ n: "v6" }, { visitor: { address: "2001:db8:1:2:ffff::9" } })).status,
		).toBe(429);
		expect((await p.submit({ n: "v6" }, { visitor: { address: "2001:db8:1:3::1" } })).status).toBe(
			429,
		);
		expect((await p.submit({ n: "v6" }, { visitor: { address: "2001:db8:2::1" } })).status).toBe(
			200,
		);
		// The window over, the address sends again.
		p.clock.now += FORM_LIMITS.visitor.window_ms;
		expect((await p.submit({ n: "later" })).status).toBe(200);
		const agent = {
			agent: true,
			checks: { honeypot: false, turnstile: "unchecked", signed_agent: true },
			visitor: { address: "198.51.100.1" },
		};
		for (let n = 0; n < FORM_LIMITS.agent.max; n++)
			expect((await p.submit({ n: `a${n}` }, agent)).status).toBe(200);
		expect((await p.submit({ n: "a" }, agent)).status).toBe(429);
	});

	it("keys an address by its /48, and one written as IPv6 as the IPv4 address it is", () => {
		expect(addressKey("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1::/48");
		expect(addressKey("2001:DB8:0001:ffff::9")).toBe("2001:db8:1::/48");
		expect(addressKey("2001:db8::1")).toBe("2001:db8:0::/48");
		expect(addressKey("::ffff:203.0.113.9")).toBe("203.0.113.9");
		expect(addressKey("::ffff:cb00:7109")).toBe("203.0.113.9");
		// Two IPv4 addresses written as IPv6 are two senders, never one /48 of zeros.
		expect(addressKey("::ffff:198.51.100.1")).not.toBe(addressKey("::ffff:198.51.100.2"));
		expect(addressKey("203.0.113.9")).toBe("203.0.113.9");
	});

	it("counts spam apart from the form's own rate: a honeypot flood from many addresses holds no person back", async () => {
		const p = await setup();
		await p.call("POST", "/v0/forms", CONTACT);
		const bot = (n: number) =>
			p.submit(
				{ name: "bot" },
				{
					checks: { honeypot: true, turnstile: "unchecked" },
					visitor: { address: `2001:db8:${n.toString(16)}::1` },
				},
			);
		for (let n = 0; n < FORM_LIMITS.spam.max; n++) expect((await bot(n + 1)).status).toBe(200);
		// The spam's own count is full: more is refused, and kept nowhere.
		const flood = await bot(999);
		expect(flood.status).toBe(429);
		expect(await p.store.getSubmission(flood.id)).toBeNull();
		// A person, from an address of their own, still sends.
		const person = await p.submit({ name: "Ada" }, { visitor: { address: "198.51.100.20" } });
		expect(person.status).toBe(200);
		expect(person.body.status).toBe("accepted");
	});

	it("with `auto`, takes no token until one from its page has passed, then asks every submission for one", async () => {
		const p = await setup();
		await p.call("POST", "/v0/forms", CONTACT);
		const missing = { checks: { honeypot: false, turnstile: "missing" } };
		// The Worker has a secret, the form's page no widget: a person's submission is no spam.
		expect((await p.submit({ name: "Ada" }, missing)).body.status).toBe("accepted");
		expect((await p.call("GET", "/v0/forms/contact")).body.turnstile_seen_at).toBeNull();
		// Its page sends a token that passes: from then on, one missing is spam.
		expect((await p.submit({ name: "Ada" })).body.status).toBe("accepted");
		const seen = await p.call("GET", "/v0/forms/contact");
		expect(seen.body.turnstile_seen_at).toBe(new Date(NOW).toISOString());
		const without = await p.submit({ name: "bot" }, missing);
		expect(without.body).toMatchObject({ status: "spam", spam: "turnstile" });
		// A change to the form keeps what it saw; and `required` asks from the first.
		await p.call("PATCH", "/v0/forms/contact", { retention_days: 30 });
		expect((await p.call("GET", "/v0/forms/contact")).body.turnstile_seen_at).toBe(
			new Date(NOW).toISOString(),
		);
		await p.call("POST", "/v0/forms", { id: "strict", turnstile: "required" });
		expect((await p.submit({ name: "x" }, { form: "strict", ...missing })).body.status).toBe(
			"spam",
		);
	});

	it("from an agent: refused where the form takes none or only signed ones, else kept, told and never recorded", async () => {
		const p = await setup();
		await p.call("POST", "/v0/forms", { id: "contact", agents: "signed" });
		await p.call("POST", "/v0/forms/contact/destinations", {
			type: "webhook",
			webhook_url: "https://hooks.example/f",
		});
		const unsigned = await p.submit(
			{ name: "bot" },
			{ agent: true, checks: { honeypot: false, turnstile: "unchecked" } },
		);
		expect(unsigned.status).toBe(403);
		expect(unsigned.body.code).toBe("signed_agents_only");
		const signed = await p.submit(
			{ name: "Agent of Ada" },
			{ agent: true, checks: { honeypot: false, turnstile: "unchecked", signed_agent: true } },
		);
		expect(signed.body).toMatchObject({ status: "accepted", record: false });
		const told = p.queued.find((message) => message.kind === "invocation");
		expect(told?.kind === "invocation" && told.globals?.event.properties).toMatchObject({
			agent: true,
			submitted_by: "an agent (signed)",
		});
		await p.call("PATCH", "/v0/forms/contact", { agents: "off" });
		expect(
			(
				await p.submit(
					{ name: "bot" },
					{ agent: true, checks: { honeypot: false, turnstile: "unchecked", signed_agent: true } },
				)
			).body.code,
		).toBe("agents_refused");
		// No form, or one turned off, takes nothing.
		expect((await p.submit({ a: "b" }, { form: "nope" })).status).toBe(404);
		// Signed only, unless the form says otherwise.
		await p.call("POST", "/v0/forms", { id: "plain" });
		expect(
			(
				await p.submit(
					{ name: "bot" },
					{ form: "plain", agent: true, checks: { honeypot: false, turnstile: "unchecked" } },
				)
			).body.code,
		).toBe("signed_agents_only");
		await p.call("PATCH", "/v0/forms/contact", { enabled: false });
		expect((await p.submit({ a: "b" })).status).toBe(404);
	});

	it("never keeps or sends a card number or SSN, unless the form names the field", async () => {
		expect(sensitiveName("cc-number")).toBe(true);
		expect(sensitiveName("cardNumber")).toBe(true);
		expect(sensitiveName("billing_ssn")).toBe(true);
		expect(sensitiveName("business_card")).toBe(false);
		expect(sensitiveValue("4242 4242 4242 4242")).toBe(true);
		expect(sensitiveValue("4242 4242 4242 4241")).toBe(false);
		expect(sensitiveValue("078-05-1120")).toBe(true);
		expect(sensitiveValue("+1 415 555 0100")).toBe(false);
		expect(contentSpam(["one link https://a.example"])).toBe(false);
		const p = await setup();
		await p.call("POST", "/v0/forms", { id: "contact", unredacted_fields: ["order"] });
		await p.call("POST", "/v0/forms/contact/destinations", {
			type: "webhook",
			webhook_url: "https://hooks.example/f",
		});
		const taken = await p.submit({
			note: "pay with 4242-4242-4242-4242, my SSN is 078-05-1120. Order 12345, call +1 415 555 0100",
			card: "4242424242424242",
			ssn: "anything",
			order: "4000056655665556",
			list: ["plain", "card 4000 0566 5566 5556 please"],
		});
		const row = (await p.call("GET", `/v0/forms/submissions/${taken.id}`)).body;
		expect(row.values).toEqual({
			note: `pay with ${REDACTED}, my SSN is ${REDACTED}. Order 12345, call +1 415 555 0100`,
			card: REDACTED,
			ssn: REDACTED,
			order: "4000056655665556",
			list: ["plain", `card ${REDACTED} please`],
		});
		expect((row.meta as Json).redacted).toEqual(["note", "card", "ssn", "list"]);
		const queued = JSON.stringify(p.queued);
		for (const kept of ["4242424242424242", "4242-4242-4242-4242", "078-05-1120", "4000 0566"])
			expect(queued).not.toContain(kept);
		// Within text: a run passing Luhn's, or SSN-shaped; not one failing it, nor part of a longer number.
		expect(redactedText("ref 4242 4242 4242 4241 ok")).toBeNull();
		expect(redactedText("id 14242424242424242x")).toBeNull();
		expect(redactedText("isbn 978-0-306-40615-7")).toBeNull();
		expect(redactedText("4242424242424242")).toBe(REDACTED);
	});

	it("keeps only its form's fields, none of the controls, within its limits", async () => {
		const p = await setup();
		await p.call("POST", "/v0/forms", { id: "contact", fields: ["name"] });
		const taken = await p.submit({
			name: "Ada",
			extra: "x",
			_gotcha: "",
			_next: "/t",
			"cf-turnstile-response": "tok",
		});
		const row = (await p.call("GET", `/v0/forms/submissions/${taken.id}`)).body;
		expect(row.values).toEqual({ name: "Ada" });
		expect((row.meta as Json).dropped).toEqual(["extra"]);
		await p.call("PATCH", "/v0/forms/contact", { fields: null });
		const many = Object.fromEntries(Array.from({ length: 51 }, (_, n) => [`f${n}`, "v"]));
		expect((await p.submit(many)).body.code).toBe("too_many_fields");
		expect((await p.submit({ long: "x".repeat(10_001) })).body.code).toBe("field_too_long");
	});

	it("is not taken without ENCRYPTION_KEY, nor from a wire that is not the Worker's", async () => {
		const p = await setup({ boxed: false });
		await p.call("POST", "/v0/forms", CONTACT);
		const refused = await p.submit({ name: "Ada" });
		expect(refused.status).toBe(404);
		expect(refused.body.code).toBe("not_configured");
		expect(await p.store.counts()).toEqual([]);
		const q = await setup();
		await q.call("POST", "/v0/forms", CONTACT);
		expect((await q.submit({ name: 1 } as Json)).status).toBe(400);
		expect((await q.submit({ name: "a" }, { id: "not-a-uuid" })).status).toBe(400);
		expect((await q.submit({ name: "a" }, { checks: { turnstile: "yes" } })).status).toBe(400);
	});
});

describe("an unsigned agent's submission (§5.65)", () => {
	it("is no way around Turnstile: spam where the form requires it, else kept and told nowhere", async () => {
		const p = await setup();
		await p.call("POST", "/v0/forms", { id: "open", agents: "any" });
		await p.call("POST", "/v0/forms", { id: "strict", agents: "any", turnstile: "required" });
		for (const form of ["open", "strict"])
			await p.call("POST", `/v0/forms/${form}/destinations`, {
				type: "webhook",
				webhook_url: "https://hooks.example/f",
			});
		const unsigned = { agent: true, checks: { honeypot: false, turnstile: "unchecked" } };
		const strict = await p.submit({ name: "bot" }, { form: "strict", ...unsigned });
		expect(strict.body).toMatchObject({ status: "spam", spam: "turnstile", record: false });
		const open = await p.submit({ name: "someone" }, { form: "open", ...unsigned });
		expect(open.body).toMatchObject({ status: "accepted", record: false });
		expect((await p.store.getSubmission(open.id))?.agent).toBe(true);
		expect(p.queued.filter((message) => message.kind === "invocation")).toHaveLength(0);
		// A signed agent's is told, required or not.
		const signed = await p.submit(
			{ name: "Agent of Ada" },
			{
				form: "strict",
				agent: true,
				checks: { honeypot: false, turnstile: "unchecked", signed_agent: true },
			},
		);
		expect(signed.body).toMatchObject({ status: "accepted", record: false });
		expect(p.queued.filter((message) => message.kind === "invocation")).toHaveLength(1);
	});
});

describe("submissions kept (§5.65)", () => {
	it("are deleted past their form's days, spam sooner, by the object's purge", async () => {
		const p = await setup();
		await p.call("POST", "/v0/forms", {
			id: "contact",
			retention_days: 10,
			spam_retention_days: 2,
		});
		const kept = await p.submit({ name: "Ada" });
		const spam = await p.submit(
			{ name: "bot" },
			{ checks: { honeypot: true, turnstile: "passed" } },
		);
		expect(await p.store.purge(NOW + 2 * DAY)).toBe(true);
		expect(await p.store.getSubmission(spam.id)).toBeNull();
		expect(await p.store.getSubmission(kept.id)).not.toBeNull();
		await p.store.purge(NOW + 10 * DAY);
		expect(await p.store.getSubmission(kept.id)).toBeNull();
		expect(await p.store.purge(NOW + 11 * DAY)).toBe(false);
	});

	it("are moved out of spam and back, exported as CSV a spreadsheet will not run, and deleted", async () => {
		const p = await setup();
		await p.call("POST", "/v0/forms", CONTACT);
		const spam = await p.submit(
			{ name: '=HYPERLINK("https://evil.example")', note: 'a, "b"' },
			{ checks: { honeypot: true, turnstile: "passed" } },
		);
		const moved = await p.call("PATCH", `/v0/forms/submissions/${spam.id}`, { spam: false });
		expect(moved.body).toMatchObject({ spam: null });
		expect(Date.parse(moved.body.expires_at as string) - NOW).toBe(90 * DAY);
		const csv = await p.call("GET", "/v0/forms/export?form=contact");
		expect(csv.headers.get("content-type")).toContain("text/csv");
		expect(csv.text).toContain(`"'=HYPERLINK(""https://evil.example"")"`);
		expect(csv.text).toContain(`"a, ""b"""`);
		expect(csv.text.split("\r\n")[0]).toBe("id,submitted_at,spam,agent,name,note");
		const json = await p.call("GET", "/v0/forms/export?form=contact&format=json");
		expect((json.body.results as Json[]).length).toBe(1);
		expect((await p.call("DELETE", `/v0/forms/submissions/${spam.id}`)).status).toBe(204);
		expect((await p.call("DELETE", `/v0/forms/submissions/${spam.id}`)).status).toBe(404);
	});

	it("are erased with the person by their distinct ids, and by an address a person asks with", async () => {
		const p = await setup();
		await p.call("POST", "/v0/forms", CONTACT);
		const theirs = await p.submit(
			{ name: "Ada" },
			{ visitor: { distinct_id: "ada", address: "203.0.113.1" } },
		);
		const byMail = await p.submit(
			{ email: " ADA@example.com " },
			{ visitor: { address: "203.0.113.2" } },
		);
		const other = await p.submit(
			{ email: "grace@example.com" },
			{ visitor: { distinct_id: "grace", address: "203.0.113.3" } },
		);
		expect(await p.store.eraseDistinctIds(["ada"])).toBe(1);
		expect(await p.store.getSubmission(theirs.id)).toBeNull();
		const asker = await p.issue(["person:write"]);
		const erased = await p.call("POST", "/v0/forms/erase", { email: "ada@EXAMPLE.com" }, asker);
		expect(erased.body).toEqual({ deleted_submissions: 1 });
		expect(await p.store.getSubmission(byMail.id)).toBeNull();
		expect(await p.store.getSubmission(other.id)).not.toBeNull();
		// The address is a keyed hash, never the plain address nor its plain hash.
		expect(JSON.stringify(p.sql.exec("SELECT * FROM submission_emails").toArray())).not.toContain(
			"grace",
		);
		expect((await p.call("POST", "/v0/forms/erase", { email: "x" }, asker)).status).toBe(400);
	});
});

describe("a form's destinations (§5.65)", () => {
	it("are made by the forms API alone, hear only their form, and run on the destinations queue", async () => {
		const p = await setup();
		await p.call("POST", "/v0/forms", CONTACT);
		await p.call("POST", "/v0/forms", { id: "other" });
		// Not through the hog functions API: the event is reserved.
		const direct = await p.call("POST", "/v0/hog_functions", {
			type: "internal_destination",
			template_id: "template-webhook",
			enabled: true,
			inputs: { url: { value: "https://hooks.example/x" } },
			filters: { source: "internal-events", events: [{ id: "$form_submission", type: "events" }] },
		});
		expect(direct.status).toBe(400);
		expect(JSON.stringify(direct.body)).toContain("reserved");
		const hook = await p.call("POST", "/v0/forms/contact/destinations", {
			type: "webhook",
			webhook_url: "https://hooks.example/f?secret=1",
		});
		expect(hook.status, hook.text).toBe(201);
		const slack = await p.call("POST", "/v0/forms/contact/destinations", {
			type: "slack",
			webhook_url: "https://hooks.slack.com/services/T0/B0/x",
		});
		expect(slack.status, slack.text).toBe(201);
		expect(
			(
				await p.call("POST", "/v0/forms/contact/destinations", {
					type: "slack",
					webhook_url: "https://evil.example/x",
				})
			).status,
		).toBe(400);
		// Read with `form:read`, never its URL.
		const listed = await p.call(
			"GET",
			"/v0/forms/contact/destinations",
			undefined,
			await p.issue(["form:read"]),
		);
		expect((listed.body.results as Json[]).length).toBe(2);
		expect(listed.text).not.toContain("secret=1");
		expect((await p.call("GET", "/v0/forms/other/destinations")).body.results).toEqual([]);
		// Another form's submission tells neither.
		await p.submit({ name: "x" }, { form: "other" });
		expect(p.queued.filter((m) => m.kind === "invocation")).toHaveLength(0);
		await p.submit({ name: "<!channel> Ada", message: "Hi & bye" });
		const invocations = p.queued.filter((m) => m.kind === "invocation");
		expect(invocations).toHaveLength(2);
		// Run as the destinations consumer runs every invocation.
		const posted: { url: string; body: string }[] = [];
		const acked: string[] = [];
		await consume(
			p.queued.map((body, n): QueuedMessage => ({
				body,
				attempts: 1,
				ack: () => void acked.push(String(n)),
				retry: () => undefined,
			})),
			{
				functions: async () => (await p.flags.listHogFunctions()) as unknown as StoredHogFunction[],
				box: await secretBox(KEY),
				destinations: () => new SqlDestinations(nodeSql(), () => p.clock.now),
				fetch: async (url, init) => {
					posted.push({ url, body: String(init?.body ?? "") });
					return new Response("{}");
				},
				now: () => p.clock.now,
			},
		);
		const webhook = posted.find((one) => one.url.startsWith("https://hooks.example/"));
		expect(JSON.parse(webhook?.body ?? "{}")).toMatchObject({
			form_id: "contact",
			fields: { name: "<!channel> Ada", message: "Hi & bye" },
		});
		const toSlack = posted.find((one) => one.url.startsWith("https://hooks.slack.com/"));
		const text = JSON.parse(toSlack?.body ?? "{}").text as string;
		expect(text).toContain("&lt;!channel&gt; Ada");
		expect(text).toContain("Hi &amp; bye");
		expect(text).not.toContain("<!channel>");
		// Deleted through the forms API.
		expect(
			(await p.call("DELETE", `/v0/forms/contact/destinations/${hook.body.id as string}`)).status,
		).toBe(204);
		expect(
			((await p.call("GET", "/v0/forms/contact/destinations")).body.results as Json[]).length,
		).toBe(1);
	});

	it("emails only an address its link confirmed, the link asking for a click and working once", async () => {
		const p = await setup();
		await p.call("POST", "/v0/forms", CONTACT);
		const before = await p.call("POST", "/v0/forms/contact/destinations", {
			type: "email",
			email_addresses: ["owner@shop.example"],
		});
		expect(before.status).toBe(400);
		expect(before.body.code).toBe("unverified_address");
		const added = await p.call("POST", "/v0/forms/addresses", { email: "Owner@Shop.example" });
		expect(added.status, added.text).toBe(201);
		expect(added.body).toMatchObject({ email: "owner@shop.example", verified: false });
		const link =
			/https:\/\/plovent\.example(\/v0\/forms\/addresses\/verify\?token=[A-Za-z0-9_-]+)/.exec(
				p.emails[0]?.text ?? "",
			)?.[1] as string;
		expect(link).toBeTruthy();
		// Opening it confirms nothing: a scanner following links.
		const opened = await p.call("GET", link, undefined, "");
		expect(opened.status).toBe(200);
		expect(opened.text).toContain('method="post"');
		expect((await p.call("GET", "/v0/forms/addresses")).body.results).toMatchObject([
			{ verified: false },
		]);
		const token = new URL(`https://x${link}`).searchParams.get("token") as string;
		const confirm = () =>
			handleApi(
				new Request("https://plovent.example/v0/forms/addresses/verify", {
					method: "POST",
					headers: { "content-type": "application/x-www-form-urlencoded" },
					body: `token=${token}`,
				}),
				ENV,
				{ forms: p.deps, now: () => p.clock.now },
			);
		expect((await confirm())?.status).toBe(200);
		expect((await confirm())?.status).toBe(410);
		const made = await p.call("POST", "/v0/forms/contact/destinations", {
			type: "email",
			email_addresses: ["owner@shop.example"],
		});
		expect(made.status, made.text).toBe(201);
		// A link a day old confirms nothing.
		await p.call("POST", "/v0/forms/addresses", { email: "late@shop.example" });
		const late = new URL(
			`https://x${/(\/v0\/forms\/addresses\/verify\?token=[A-Za-z0-9_-]+)/.exec(p.emails[1]?.text ?? "")?.[1]}`,
		).searchParams.get("token");
		p.clock.now += 25 * 3_600_000;
		const expired = await handleApi(
			new Request("https://plovent.example/v0/forms/addresses/verify", {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: `token=${late}`,
			}),
			ENV,
			{ forms: p.deps, now: () => p.clock.now },
		);
		expect(expired?.status).toBe(410);
		// Removed while a destination still emails it, it would go on being emailed: refused until that is gone.
		const removed = await p.call("DELETE", "/v0/forms/addresses/owner@shop.example");
		expect(removed.status).toBe(409);
		expect(removed.body.code).toBe("address_in_use");
		expect(
			(await p.call("DELETE", `/v0/forms/contact/destinations/${made.body.id as string}`)).status,
		).toBe(204);
		expect((await p.call("DELETE", "/v0/forms/addresses/owner@shop.example")).status).toBe(204);
	});
});
