// Conversions from a server (API.md §5.61, the internal plan's F6),
// through the API: a `conversion:write` credential, held by name, and never a
// public project token, an agent's or a limited `*`; Standard Webhooks
// signatures checked where sent and required where the project says, the
// timestamp the send's, within five minutes, so an old conversion is signed
// today and a replay is a duplicate; each conversion deduplicated in the
// project by its event and `event_id` across batches and requests at once;
// identity by `distinct_id`, then `plovent_id`, then a hashed email the
// project's identified people set, its matches forgotten with the person;
// each answered, with 503 where any is to be sent again; never a person's
// properties; and each stored as an event with its revenue and currency.

import { createHash, randomBytes } from "node:crypto";
import { secretBox } from "@plovent/secrets";
import { describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import {
	type ConversionsDeps,
	type ConversionWire,
	conversionKey,
	conversionUuid,
	signConversions,
} from "./conversions.ts";
import { MemoryTokenStore } from "./tokens.ts";

type Json = Record<string, unknown>;

const ADMIN = "admin-secret-for-tests";
const NOW = Date.parse("2026-11-18T12:00:00Z");
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "shop", PROJECT_TOKEN: "phc_shop" };
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The objects, ingest and keys, in memory: what `apps/edge-self` builds from `ConversionsDO`. */
class Memory {
	readonly taken = new Map<string, number>();
	readonly pending = new Set<string>();
	readonly emails = new Map<string, string>();
	readonly settings = new Map<string, string>();
	readonly stored: ConversionWire[] = [];
	/** What ingest answers, by uuid, where not `stored`. */
	readonly outcome = new Map<string, string>();
	failIngest = false;
	/** The project and token each ingest was asked with. */
	readonly projects: { id: string; token: string }[] = [];
	overLimit = false;
	/** Called between a claim and its settling: a request arriving meanwhile. */
	meanwhile: (() => Promise<void>) | null = null;

	deps(box: ConversionsDeps["box"], keyed = true): ConversionsDeps {
		return {
			claim: async (project, keys) => {
				const verdicts = keys.map((key, at) => {
					const name = `${project}:${key}`;
					if (keys.indexOf(key) !== at) return "copy" as const;
					if (this.taken.has(name)) return "copy" as const;
					if (this.pending.has(name)) return "busy" as const;
					this.pending.add(name);
					return "new" as const;
				});
				const later = this.meanwhile;
				this.meanwhile = null;
				if (later) await later();
				return {
					verdicts,
					settle: async (taken) => {
						for (const [at, key] of keys.entries()) {
							if (verdicts[at] !== "new") continue;
							const name = `${project}:${key}`;
							this.pending.delete(name);
							if (taken.has(at)) this.taken.set(name, NOW);
						}
					},
				};
			},
			match: async (project, keys) =>
				keys.map((key) => this.emails.get(`${project}:${key}`) ?? null),
			emailKey: keyed ? async (project, hash) => sha256(`pepper:${project}:${hash}`) : null,
			readSettings: async (project) => this.settings.get(project) ?? null,
			writeSettings: async (project, body, expected) => {
				if ((this.settings.get(project) ?? null) !== expected) return false;
				this.settings.set(project, body);
				return true;
			},
			box,
			ingest: async (project, events) => {
				this.projects.push(project);
				if (this.failIngest) throw new Error("the stream is down");
				const outcomes = new Map<string, string>();
				for (const event of events) {
					const said = this.outcome.get(event.uuid) ?? "stored";
					outcomes.set(event.uuid, said);
					if (said === "stored" && !this.overLimit) this.stored.push(event);
				}
				return { over_limit: this.overLimit, outcomes };
			},
		};
	}

	/** What an identify with an email would have kept: the indexer's work, with the same pepper. */
	identified(email: string, distinctId: string, project = "shop"): void {
		const hash = sha256(email.trim().toLowerCase());
		this.emails.set(`${project}:${sha256(`pepper:${project}:${hash}`)}`, distinctId);
	}
}

async function setup(options: { keyed?: boolean; boxed?: boolean } = {}) {
	const memory = new Memory();
	const tokens = new MemoryTokenStore();
	const box = options.boxed === false ? null : await secretBox(randomBytes(32).toString("base64"));
	let clock = NOW;
	const opts = () => ({
		tokens,
		now: () => clock,
		conversions: memory.deps(box, options.keyed !== false),
	});
	const call = async (
		method: string,
		path: string,
		token: string,
		body?: unknown,
		headers: Record<string, string> = {},
	) => {
		const text =
			body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
					...headers,
				},
				...(text === undefined ? {} : { body: text }),
			}),
			ENV,
			opts(),
		);
		if (!response) throw new Error("not an API path");
		return {
			status: response.status,
			headers: response.headers,
			body: (await response.json()) as Json,
		};
	};
	const issue = async (body: Json) => {
		const made = await call("POST", "/v0/tokens", ADMIN, { label: "t", ...body });
		return made;
	};
	const server = (await issue({ scopes: ["conversions"] })).body.token as string;
	const send = (body: unknown, headers?: Record<string, string>, token = server) =>
		call("POST", "/v0/conversions", token, body, headers);
	return {
		memory,
		call,
		issue,
		server,
		send,
		at: (ms: number) => {
			clock = ms;
		},
	};
}

const results = (body: Json) => body.results as Json[];

describe("POST /v0/conversions", () => {
	it("stores a conversion as an event with its revenue, currency, time and a uuid of its own", async () => {
		const t = await setup();
		const sent = await t.send({
			event_id: "ord_1",
			event: "purchase",
			timestamp: "2026-10-01T09:30:00Z",
			distinct_id: "user-7",
			revenue: 49.5,
			currency: "eur",
			source: "stripe",
			properties: { plan: "pro" },
		});
		expect(sent.status).toBe(200);
		const key = await conversionKey("shop", "purchase", "ord_1");
		expect(sent.body).toMatchObject({
			accepted: 1,
			duplicate: 0,
			rejected: 0,
			retry: 0,
			signed: false,
		});
		expect(results(sent.body)[0]).toEqual({
			index: 0,
			event_id: "ord_1",
			status: "accepted",
			uuid: conversionUuid(key),
			matched_by: "distinct_id",
		});
		expect(t.memory.stored).toEqual([
			{
				event: "purchase",
				uuid: conversionUuid(key),
				distinct_id: "user-7",
				timestamp: "2026-10-01T09:30:00.000Z",
				properties: {
					plan: "pro",
					revenue: 49.5,
					currency: "EUR",
					$process_person_profile: false,
					$lib: "plovent-conversions",
					$conversion_event_id: "ord_1",
					$conversion_source: "stripe",
					$conversion_matched_by: "distinct_id",
				},
			},
		]);
		// Stored as the project's own SDK would send it: its token.
		expect(t.memory.projects).toEqual([{ id: "shop", token: "phc_shop" }]);
		// A version 8 uuid, its variant RFC 9562's.
		expect(conversionUuid(key)).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
	});

	it("is `$conversion` unless named, takes a list or `{conversions}`, and an event id that is a number", async () => {
		const t = await setup();
		const listed = await t.send([{ event_id: 7, distinct_id: "a" }]);
		expect(results(listed.body)[0]).toMatchObject({ status: "accepted", event_id: "7" });
		expect(t.memory.stored[0]?.event).toBe("$conversion");
		const wrapped = await t.send({ conversions: [{ event_id: "8", distinct_id: "a" }] });
		expect(wrapped.body.accepted).toBe(1);
	});

	describe("the credential", () => {
		it("needs `conversion:write`: another scope is 403, and a public project token 401", async () => {
			const t = await setup();
			const reader = (await t.issue({ scopes: ["query:read"] })).body.token as string;
			const refused = await t.send({ event_id: "1", distinct_id: "a" }, {}, reader);
			expect(refused.status).toBe(403);
			expect(refused.body).toMatchObject({
				code: "missing_scope",
				extra: { scope: "conversion:write" },
			});
			const publicToken = await t.send({ event_id: "1", distinct_id: "a" }, {}, "phc_shop");
			expect(publicToken.status).toBe(401);
			expect(t.memory.stored).toEqual([]);
		});

		it("is held by name: a limited `*` sends none, full access does", async () => {
			const t = await setup();
			const limitedStar = (await t.issue({ scopes: ["*"], full_access: false })).body
				.token as string;
			const refused = await t.send({ event_id: "1", distinct_id: "a" }, {}, limitedStar);
			expect(refused.status).toBe(403);
			expect(refused.body).toMatchObject({ extra: { scope: "conversion:write" } });
			const admin = (await t.issue({ scopes: ["admin"] })).body.token as string;
			expect((await t.send({ event_id: "1", distinct_id: "a" }, {}, admin)).status).toBe(200);
		});

		it("is never an agent's: issuing it on the agent template is refused", async () => {
			const t = await setup();
			const agent = await t.issue({ scopes: ["agent", "conversion:write"] });
			expect(agent.status).toBe(400);
			expect(JSON.stringify(agent.body)).toContain("conversions");
			const agentNamed = await t.issue({ scopes: ["agent", "conversions"] });
			expect(agentNamed.status).toBe(400);
			const made = await t.issue({ scopes: ["conversions"] });
			expect(made.body).toMatchObject({ template: "conversions", limited: true });
		});
	});

	describe("signatures", () => {
		const signed = async (secret: string, body: string, at: number, id = "msg_1") => ({
			"webhook-id": id,
			"webhook-timestamp": String(Math.floor(at / 1000)),
			"webhook-signature": `v1,${await signConversions(secret, id, Math.floor(at / 1000), body)}`,
		});

		it("takes a valid one, refuses a wrong one, and one past five minutes either way", async () => {
			const t = await setup();
			const made = await t.call("POST", "/v0/conversions/signing_secrets", ADMIN);
			expect(made.status).toBe(201);
			const secret = made.body.secret as string;
			expect(secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
			const body = JSON.stringify({ event_id: "1", distinct_id: "a" });
			const ok = await t.send(body, await signed(secret, body, NOW));
			expect(ok.status).toBe(200);
			expect(ok.body.signed).toBe(true);
			const tampered = JSON.stringify({ event_id: "2", distinct_id: "a" });
			const wrong = await t.send(tampered, await signed(secret, body, NOW));
			expect(wrong.status).toBe(401);
			expect(wrong.body.code).toBe("signature_invalid");
			for (const skew of [-301_000, 301_000]) {
				const late = await t.send(body, await signed(secret, body, NOW + skew));
				expect(late.status).toBe(401);
				expect(late.body.code).toBe("signature_expired");
			}
			// Within the five minutes: taken.
			const fresh = JSON.stringify({ event_id: "3", distinct_id: "a" });
			expect((await t.send(fresh, await signed(secret, fresh, NOW - 299_000))).status).toBe(200);
		});

		it("covers the send, not the conversion: last month's order is signed today", async () => {
			const t = await setup();
			const secret = (await t.call("POST", "/v0/conversions/signing_secrets", ADMIN)).body
				.secret as string;
			const body = JSON.stringify({
				event_id: "old",
				distinct_id: "a",
				timestamp: "2026-10-01T00:00:00Z",
			});
			const ok = await t.send(body, await signed(secret, body, NOW));
			expect(ok.status).toBe(200);
			expect(t.memory.stored[0]?.timestamp).toBe("2026-10-01T00:00:00.000Z");
		});

		it("answers a replay within the window as a duplicate, never a second event", async () => {
			const t = await setup();
			const secret = (await t.call("POST", "/v0/conversions/signing_secrets", ADMIN)).body
				.secret as string;
			const body = JSON.stringify({ event_id: "r", distinct_id: "a", revenue: 10 });
			const headers = await signed(secret, body, NOW);
			expect((await t.send(body, headers)).body.accepted).toBe(1);
			t.at(NOW + 60_000);
			const replay = await t.send(body, headers);
			expect(replay.status).toBe(200);
			expect(results(replay.body)[0]?.status).toBe("duplicate");
			expect(t.memory.stored).toHaveLength(1);
			// Replayed after the window, refused before anything is read.
			t.at(NOW + 400_000);
			expect((await t.send(body, headers)).body.code).toBe("signature_expired");
		});

		it("is required where the project says, and needs a secret to require", async () => {
			const t = await setup();
			const early = await t.call("PATCH", "/v0/conversions/settings", ADMIN, {
				signatures: "required",
			});
			expect(early.status).toBe(409);
			expect(early.body.code).toBe("no_signing_secret");
			const secret = (await t.call("POST", "/v0/conversions/signing_secrets", ADMIN)).body
				.secret as string;
			expect(
				(await t.call("PATCH", "/v0/conversions/settings", ADMIN, { signatures: "required" }))
					.status,
			).toBe(200);
			const unsigned = await t.send({ event_id: "1", distinct_id: "a" });
			expect(unsigned.status).toBe(401);
			expect(unsigned.body.code).toBe("signature_required");
			const body = JSON.stringify({ event_id: "1", distinct_id: "a" });
			expect((await t.send(body, await signed(secret, body, NOW))).status).toBe(200);
		});

		it("takes what it can while a secret cannot be opened: unsigned as ever, signed by another", async () => {
			const t = await setup();
			const secret = (await t.call("POST", "/v0/conversions/signing_secrets", ADMIN)).body
				.secret as string;
			// A secret sealed under a key this deployment no longer holds, beside the live one.
			const kept = JSON.parse(t.memory.settings.get("shop") ?? "{}") as {
				secrets: Record<string, unknown>[];
			};
			kept.secrets.unshift({ ...kept.secrets[0], id: "lost", sealed: "not-a-sealed-secret" });
			t.memory.settings.set("shop", JSON.stringify(kept));
			const unsigned = await t.send({ event_id: "1", distinct_id: "a" });
			expect(unsigned.status).toBe(200);
			expect(unsigned.body).toMatchObject({ accepted: 1, signed: false });
			const body = JSON.stringify({ event_id: "2", distinct_id: "a" });
			const signedOne = await t.send(body, await signed(secret, body, NOW));
			expect(signedOne.status).toBe(200);
			expect(signedOne.body).toMatchObject({ accepted: 1, signed: true });
		});

		it("refuses a signature it cannot check, and one missing a header", async () => {
			const t = await setup();
			const body = JSON.stringify({ event_id: "1", distinct_id: "a" });
			const fake = `whsec_${randomBytes(32).toString("base64")}`;
			const none = await t.send(body, await signed(fake, body, NOW));
			expect(none.body.code).toBe("signature_unverifiable");
			const partial = await t.send(body, { "webhook-id": "x" });
			expect(partial.body.code).toBe("signature_invalid");
		});

		it("rotates: the secret before verifies for its hours, then stops", async () => {
			const t = await setup();
			const first = (await t.call("POST", "/v0/conversions/signing_secrets", ADMIN)).body
				.secret as string;
			const second = await t.call("POST", "/v0/conversions/signing_secrets", ADMIN, {
				previous_valid_hours: 1,
			});
			expect((second.body.settings as Json).signing_secrets).toHaveLength(2);
			const body = JSON.stringify({ event_id: "1", distinct_id: "a" });
			expect((await t.send(body, await signed(first, body, NOW))).status).toBe(200);
			t.at(NOW + 3_600_001);
			const later = JSON.stringify({ event_id: "2", distinct_id: "a" });
			expect((await t.send(later, await signed(first, later, NOW + 3_600_001))).status).toBe(401);
			expect(
				(await t.send(later, await signed(second.body.secret as string, later, NOW + 3_600_001)))
					.status,
			).toBe(200);
			// Several signatures in the header, as a sender rotating sends them: one live is enough.
			const both = JSON.stringify({ event_id: "3", distinct_id: "a" });
			const ts = Math.floor((NOW + 3_600_001) / 1000);
			const header = `v1,${await signConversions(first, "m", ts, both)} v1,${await signConversions(second.body.secret as string, "m", ts, both)}`;
			expect(
				(
					await t.send(both, {
						"webhook-id": "m",
						"webhook-timestamp": String(ts),
						"webhook-signature": header,
					})
				).status,
			).toBe(200);
		});

		it("never shows a secret again, and needs the deployment's key to keep one", async () => {
			const t = await setup();
			await t.call("POST", "/v0/conversions/signing_secrets", ADMIN);
			const read = await t.call("GET", "/v0/conversions/settings", ADMIN);
			expect(JSON.stringify(read.body)).not.toContain("whsec_");
			expect(read.body).toMatchObject({
				signatures: "optional",
				tolerance_seconds: 300,
				dedupe_days: 7,
			});
			const unboxed = await setup({ boxed: false });
			expect((await unboxed.call("POST", "/v0/conversions/signing_secrets", ADMIN)).body.code).toBe(
				"not_configured",
			);
		});
	});

	describe("dedupe in the project", () => {
		it("answers the same event id a duplicate across batches, and within one", async () => {
			const t = await setup();
			await t.send({ event_id: "o1", distinct_id: "a" });
			const again = await t.send([
				{ event_id: "o1", distinct_id: "someone-else" },
				{ event_id: "o2", distinct_id: "a" },
				{ event_id: "o2", distinct_id: "a" },
			]);
			expect(results(again.body).map((one) => [one.status, one.reason])).toEqual([
				["duplicate", undefined],
				["accepted", undefined],
				["duplicate", "in_batch"],
			]);
			expect(t.memory.stored.map((one) => one.properties.$conversion_event_id)).toEqual([
				"o1",
				"o2",
			]);
		});

		it("keeps the event name in the key, as Meta's pairs it", async () => {
			const t = await setup();
			await t.send({ event_id: "x", event: "lead", distinct_id: "a" });
			const other = await t.send({ event_id: "x", event: "purchase", distinct_id: "a" });
			expect(results(other.body)[0]?.status).toBe("accepted");
		});

		it("answers a request at once storing the same one `retry`, then a duplicate", async () => {
			const t = await setup();
			let second: Awaited<ReturnType<typeof t.send>> | undefined;
			t.memory.meanwhile = async () => {
				second = await t.send({ event_id: "c", distinct_id: "a" });
			};
			const first = await t.send({ event_id: "c", distinct_id: "a" });
			expect(results(first.body)[0]?.status).toBe("accepted");
			expect(second?.status).toBe(503);
			expect(second?.headers.get("retry-after")).toBe("5");
			expect(results(second?.body ?? {})[0]).toMatchObject({
				status: "retry",
				reason: "in_flight",
			});
			expect(results((await t.send({ event_id: "c", distinct_id: "a" })).body)[0]?.status).toBe(
				"duplicate",
			);
			expect(t.memory.stored).toHaveLength(1);
		});

		it("lets go what ingest did not take, so it is stored when sent again", async () => {
			const t = await setup();
			t.memory.failIngest = true;
			const down = await t.send([{ event_id: "d", distinct_id: "a" }]);
			expect(down.status).toBe(503);
			expect(results(down.body)[0]).toMatchObject({ status: "retry", reason: "not_stored" });
			t.memory.failIngest = false;
			const key = await conversionKey("shop", "$conversion", "e");
			t.memory.outcome.set(conversionUuid(key), "unsent");
			const unsent = await t.send([
				{ event_id: "d", distinct_id: "a" },
				{ event_id: "e", distinct_id: "a" },
			]);
			expect(unsent.status).toBe(503);
			expect(results(unsent.body).map((one) => one.status)).toEqual(["accepted", "retry"]);
			t.memory.outcome.clear();
			const later = await t.send([
				{ event_id: "d", distinct_id: "a" },
				{ event_id: "e", distinct_id: "a" },
			]);
			expect(later.status).toBe(200);
			expect(results(later.body).map((one) => one.status)).toEqual(["duplicate", "accepted"]);
		});

		it("refuses what is over the day's quota, and lets it go for tomorrow", async () => {
			const t = await setup();
			t.memory.overLimit = true;
			const over = await t.send({ event_id: "q", distinct_id: "a" });
			expect(results(over.body)[0]).toMatchObject({ status: "rejected", reason: "over_quota" });
			t.memory.overLimit = false;
			expect(results((await t.send({ event_id: "q", distinct_id: "a" })).body)[0]?.status).toBe(
				"accepted",
			);
		});
	});

	describe("identity", () => {
		it("goes by `distinct_id`, then `plovent_id`, then the email's hash", async () => {
			const t = await setup();
			t.memory.identified("Ada@Example.com ", "ada-id");
			await t.call("PATCH", "/v0/conversions/settings", ADMIN, { email_match: true });
			const hash = sha256("ada@example.com");
			const sent = await t.send([
				{ event_id: "1", distinct_id: "d", plovent_id: "p", email_sha256: hash },
				{ event_id: "2", plovent_id: "p", email_sha256: hash },
				{ event_id: "3", email_sha256: hash.toUpperCase() },
			]);
			expect(results(sent.body).map((one) => one.matched_by)).toEqual([
				"distinct_id",
				"plovent_id",
				"email",
			]);
			expect(t.memory.stored.map((one) => one.distinct_id)).toEqual(["d", "p", "ada-id"]);
			// Each carries the hash it named, the endpoint's own mark, for the ad platforms (§5.63).
			expect(t.memory.stored.map((one) => one.properties.$conversion_email_sha256)).toEqual([
				hash,
				hash,
				hash,
			]);
		});

		it("refuses none, an unmatched email, the cookieless placeholder, and matching while it is off", async () => {
			const t = await setup();
			const hash = sha256("nobody@example.com");
			const off = await t.send([
				{ event_id: "1" },
				{ event_id: "2", email_sha256: hash },
				{ event_id: "3", plovent_id: "$posthog_cookieless" },
				{ event_id: "4", email_sha256: "ada@example.com" },
			]);
			expect(results(off.body).map((one) => one.reason)).toEqual([
				"identity_missing",
				"email_match_off",
				"cookieless_id",
				"email_sha256_invalid",
			]);
			await t.call("PATCH", "/v0/conversions/settings", ADMIN, { email_match: true });
			const none = await t.send({ event_id: "2", email_sha256: hash });
			expect(results(none.body)[0]).toMatchObject({ status: "rejected", reason: "no_match" });
			expect(t.memory.stored).toEqual([]);
		});

		it("matches no email once the person is erased", async () => {
			const t = await setup();
			t.memory.identified("ada@example.com", "ada-id");
			await t.call("PATCH", "/v0/conversions/settings", ADMIN, { email_match: true });
			// What the erasure's `matches` does: every key the person's distinct ids set, forgotten.
			for (const [key, id] of t.memory.emails) if (id === "ada-id") t.memory.emails.delete(key);
			const sent = await t.send({ event_id: "z", email_sha256: sha256("ada@example.com") });
			expect(results(sent.body)[0]?.reason).toBe("no_match");
		});

		it("keys the match per project, never by the plain hash", async () => {
			const t = await setup();
			t.memory.identified("ada@example.com", "ada-id", "another");
			await t.call("PATCH", "/v0/conversions/settings", ADMIN, { email_match: true });
			const sent = await t.send({ event_id: "z", email_sha256: sha256("ada@example.com") });
			expect(results(sent.body)[0]?.reason).toBe("no_match");
			expect(
				[...t.memory.emails.keys()].some((key) => key.includes(sha256("ada@example.com"))),
			).toBe(false);
		});

		it("needs the deployment's key to turn matching on", async () => {
			const t = await setup({ keyed: false });
			const refused = await t.call("PATCH", "/v0/conversions/settings", ADMIN, {
				email_match: true,
			});
			expect(refused.status).toBe(409);
			expect(refused.body.code).toBe("email_match_unavailable");
		});
	});

	describe("what a conversion may say", () => {
		it("refuses a person's properties, Plovent's own, and revenue twice", async () => {
			const t = await setup();
			const sent = await t.send([
				{ event_id: "1", distinct_id: "a", properties: { $set: { plan: "pro" } } },
				{ event_id: "2", distinct_id: "a", properties: { $set_once: { first: 1 } } },
				{ event_id: "3", distinct_id: "a", properties: { $process_person_profile: true } },
				{ event_id: "4", distinct_id: "a", properties: { revenue: 5 } },
				{ event_id: "5", distinct_id: "a", properties: { $conversion_source: "x" } },
				{ event_id: "6", distinct_id: "a", properties: { $session_id: "s-1", note: "kept" } },
			]);
			expect(results(sent.body).map((one) => one.reason ?? one.status)).toEqual([
				"person_properties_not_allowed",
				"person_properties_not_allowed",
				"reserved_property",
				"reserved_property",
				"reserved_property",
				"accepted",
			]);
			expect(t.memory.stored[0]?.properties.$session_id).toBe("s-1");
		});

		it("refuses each bad field with its reason, the rest of the batch kept", async () => {
			const t = await setup();
			const sent = await t.send([
				{ distinct_id: "a" },
				{ event_id: "", distinct_id: "a" },
				{ event_id: "1", event: "$pageview", distinct_id: "a" },
				{ event_id: "2", distinct_id: "a", timestamp: "yesterday" },
				{ event_id: "3", distinct_id: "a", timestamp: NOW + 2 * 86_400_000 },
				{ event_id: "4", distinct_id: "a", revenue: "12" },
				{ event_id: "5", distinct_id: "a", currency: "dollars" },
				{ event_id: "6", distinct_id: "a", email: "ada@example.com" },
				"not an object",
				{ event_id: "7", distinct_id: "a", revenue: -20, currency: "usd" },
			]);
			expect(results(sent.body).map((one) => one.reason ?? one.status)).toEqual([
				"event_id_missing",
				"event_id_invalid",
				"event_invalid",
				"timestamp_invalid",
				"timestamp_in_future",
				"revenue_invalid",
				"currency_invalid",
				"unknown_field",
				"not_an_object",
				"accepted",
			]);
			expect(sent.status).toBe(200);
			expect(sent.body).toMatchObject({ accepted: 1, rejected: 9 });
		});

		it("refuses a body of none, of more than a hundred, and one that is no JSON", async () => {
			const t = await setup();
			expect((await t.send([])).status).toBe(400);
			const many = Array.from({ length: 101 }, (_, i) => ({
				event_id: String(i),
				distinct_id: "a",
			}));
			expect((await t.send(many)).body.code).toBe("too_many_conversions");
			expect((await t.send("{not json")).body.code).toBe("invalid_json");
			expect((await t.send({ hello: 1 })).body.code).toBe("invalid_body");
		});
	});

	it("says it is not set up without the objects", async () => {
		const tokens = new MemoryTokenStore();
		const response = await handleApi(
			new Request("https://example.com/v0/conversions", {
				method: "POST",
				headers: { authorization: `Bearer ${ADMIN}` },
				body: JSON.stringify({ event_id: "1", distinct_id: "a" }),
			}),
			ENV,
			{ tokens, now: () => NOW },
		);
		if (!response) throw new Error("not an API path");
		expect(response.status).toBe(404);
		expect(((await response.json()) as Json).code).toBe("not_configured");
	});
});
