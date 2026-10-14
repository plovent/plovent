/**
 * PII scrubbing, held to PostHog's `nodejs/src/logs/log-pii-scrub.test.ts`
 * at `019dfc5109`, every case; its records' attribute values as text, as
 * they are kept here, where PostHog's wire carries each as JSON. Secrets are
 * built by concatenation, so that no line reads as a live credential to a
 * secret scanner.
 *
 * And plovent's own: the rules run each alone and merged give what PostHog's
 * one alternation gives, over every kind of match and their ties.
 */

/* oxlint-disable eslint/no-useless-concat -- secrets built in parts, so no line reads as a live credential */

import { RE2JS } from "re2js";
import { describe, expect, it } from "vitest";
import {
	PII_REDACTED,
	PII_RULES,
	scrubLogRecord,
	scrubPlainString,
	scrubPlainStringWithStats,
	type ScrubbedRecord,
} from "./pii.ts";

describe("log-pii-scrub", () => {
	describe("attribute cells", () => {
		it("keeps a redacted attribute as text, where PostHog's wire encodes it as a JSON string", () => {
			const r: ScrubbedRecord = { body: null, attributes: { a: "ok", b: "x@y.co" } };
			scrubLogRecord(r);
			expect(r.attributes).toEqual({ a: "ok", b: PII_REDACTED });
		});
	});

	describe("scrubPlainString", () => {
		// Bearer keeps its prefix, so it is the one shape the table below cannot assert.
		it("redacts Bearer tokens", () => {
			expect(scrubPlainString("Authorization: Bearer abc.def.ghi")).toBe(
				`Authorization: Bearer ${PII_REDACTED}`,
			);
		});

		it.each([
			["email addresses", "user@example.com"],
			["Stripe-style secret keys", "sk_" + "test_" + "123456789012345678901234"],
			["GitHub personal access tokens", "gh" + "p_" + "A1b2C3d4E5f6G7h8I9j0KlMnOpQrStUvWxYz"],
			["GitHub server tokens", "gh" + "s_" + "A1b2C3d4E5f6G7h8I9j0KlMnOpQrStUvWxYz"],
			["Slack tokens", "xox" + "b-" + "123456789012-abcdefghijkl"],
			["AWS access key ids", "AKIA" + "IOSFODNN7EXAMPLE"],
			["JWTs", "ey" + "JhbGciOiJIUzI1NiJ9" + "." + "eyJzdWIiOiIxMjMifQ" + "." + "S1gnAtUr3-_x"],
		])("redacts %s", (_label, secret) => {
			expect(scrubPlainString(`credential ${secret} rejected`)).toBe(
				`credential ${PII_REDACTED} rejected`,
			);
		});

		it.each([
			["a word that opens like a GitHub prefix", "ghost_writer opened a file"],
			["a truncated AWS key id", "AKIAIOSFODNN7 is too short"],
			["a base64 word that is not a JWT", "eyJhbGciOiJIUzI1NiJ9 alone"],
		])("leaves %s alone", (_label, input) => {
			expect(scrubPlainString(input)).toBe(input);
		});

		it("does not redact PAN-like digit runs (lite scrub)", () => {
			expect(scrubPlainString("card 4242424242424242 end")).toBe("card 4242424242424242 end");
			expect(scrubPlainString("card 4242-4242-4242-4242 end")).toBe("card 4242-4242-4242-4242 end");
			expect(scrubPlainString("id 4242424242424243")).toBe("id 4242424242424243");
		});

		it("stops Bearer redaction at the first non-ASCII token character (ASCII-only rule)", () => {
			expect(scrubPlainString("Bearer cafétoken")).toBe(`Bearer ${PII_REDACTED}étoken`);
		});

		it("leaves digit runs with fullwidth digits unchanged", () => {
			const panWithFullwidthOne = "4242424242１42424242";
			expect(scrubPlainString(`card ${panWithFullwidthOne} end`)).toBe(
				`card ${panWithFullwidthOne} end`,
			);
		});
	});

	describe("scrubPlainStringWithStats", () => {
		const syntheticStripeTestKey = "sk_" + "test_" + "123456789012345678901234";

		it.each([
			{
				_label: "no pattern matches",
				input: "no patterns here",
				expected: { output: "no patterns here", piiReplacements: 0 },
			},
			{
				_label: "one count per email address",
				input: "a@b.com and c@d.com",
				expected: { output: `${PII_REDACTED} and ${PII_REDACTED}`, piiReplacements: 2 },
			},
			{
				_label: "Bearer-shaped token: one count, preserves Bearer prefix in output",
				input: "Authorization: Bearer abc.def.ghi",
				expected: { output: `Authorization: Bearer ${PII_REDACTED}`, piiReplacements: 1 },
			},
			{
				_label: "Stripe sk_ key: one count",
				input: `key ${syntheticStripeTestKey} end`,
				expected: { output: `key ${PII_REDACTED} end`, piiReplacements: 1 },
			},
			{
				_label: "Bearer, Stripe, and email each add one to the count",
				input: `Authorization: Bearer abc.def.ghi ${syntheticStripeTestKey} a@b.co`,
				expected: {
					output: `Authorization: Bearer ${PII_REDACTED} ${PII_REDACTED} ${PII_REDACTED}`,
					piiReplacements: 3,
				},
			},
		] as const)("$_label", ({ input, expected }) => {
			expect(scrubPlainStringWithStats(input)).toEqual(expected);
		});

		it("scrubs a multi-megabyte value with thousands of matches without a quadratic stall", () => {
			// PostHog's case, judged by how the work grows rather than by PostHog's
			// one-second limit, which the whole suite's parallel load can pass on its
			// own: four times the matches take about four times the work when the
			// scrub is linear (measured 2026-10-09: 47, 187 and 782 ms for 2,000,
			// 8,000 and 32,000), and about sixteen times when it is quadratic. Work is
			// this process's CPU time, which waiting for a busy machine does not add
			// to; each size's least of three runs, interleaved.
			const EMAIL_COUNT = 8000;
			const filler = "x".repeat(240);
			const inputOf = (count: number) =>
				Array.from({ length: count }, (_, i) => `user${i}@example.com ${filler}`).join(" ");
			const small = inputOf(EMAIL_COUNT / 4);
			const input = inputOf(EMAIL_COUNT);
			const timed = (value: string) => {
				const started = process.cpuUsage();
				const scrubbed = scrubPlainStringWithStats(value);
				const spent = process.cpuUsage(started);
				return { scrubbed, ms: (spent.user + spent.system) / 1000 };
			};
			let smallMs = Number.POSITIVE_INFINITY;
			let largeMs = Number.POSITIVE_INFINITY;
			let result = scrubPlainStringWithStats("");
			for (let run = 0; run < 3; run++) {
				smallMs = Math.min(smallMs, timed(small).ms);
				const large = timed(input);
				largeMs = Math.min(largeMs, large.ms);
				result = large.scrubbed;
			}
			const { output, piiReplacements } = result;
			expect(piiReplacements).toBe(EMAIL_COUNT);
			expect(output).not.toContain("@example.com");
			expect(output.split(PII_REDACTED)).toHaveLength(EMAIL_COUNT + 1);
			// Between linear's 4 and quadratic's 16, floored at a millisecond.
			expect(largeMs / Math.max(smallMs, 1)).toBeLessThan(10);
			// And never a stall, however loaded the machine.
			expect(largeMs).toBeLessThan(10_000);
		});
	});

	describe("scrubLogRecord", () => {
		const baseRecord = (): ScrubbedRecord & Record<string, unknown> => ({
			uuid: "u1",
			trace_id: null,
			span_id: null,
			trace_flags: null,
			timestamp: null,
			observed_timestamp: null,
			body: null,
			severity_text: null,
			severity_number: null,
			service_name: null,
			resource_attributes: null,
			instrumentation_scope: null,
			event_name: null,
			attributes: null,
		});

		it("scrubs pattern-shaped PII inside a JSON body string without parsing the JSON tree", () => {
			const r = baseRecord();
			r.body = JSON.stringify({ user: "a@b.co", nested: { line: "Bearer xyz" } });
			scrubLogRecord(r);
			const parsed = JSON.parse(r.body as string) as { user: string; nested: { line: string } };
			expect(parsed.user).toBe(PII_REDACTED);
			expect(parsed.nested.line).toBe(`Bearer ${PII_REDACTED}`);
		});

		it("does not redact JSON body values by object key alone (opaque secrets stay unless pattern matches)", () => {
			const r = baseRecord();
			r.body = JSON.stringify({
				password: "hunter2",
				api_key: "secret-value",
				note: "no patterns",
			});
			scrubLogRecord(r);
			const parsed = JSON.parse(r.body as string) as {
				password: string;
				api_key: string;
				note: string;
			};
			expect(parsed.password).toBe("hunter2");
			expect(parsed.api_key).toBe("secret-value");
			expect(parsed.note).toBe("no patterns");
		});

		it("scrubs non-JSON body as plain text", () => {
			const r = baseRecord();
			r.body = "plain err@mail.com log";
			scrubLogRecord(r);
			expect(r.body).toBe(`plain ${PII_REDACTED} log`);
		});

		it("scrubs pattern-shaped PII in log attributes; does not mutate resource_attributes or metadata string fields", () => {
			const r = baseRecord();
			r.body = "ok";
			r.attributes = { safe: "ok", auth_token: "secret@x.com" };
			r.resource_attributes = { host: "srv", note: "x@example.com" };
			r.service_name = "svc@corp.example";
			r.severity_text = "warn ops@example.com";
			r.event_name = "evt user@host.invalid";
			r.instrumentation_scope = "scope@lib.example";
			scrubLogRecord(r);
			expect(r.body).toBe("ok");
			expect(r.attributes).toEqual({ safe: "ok", auth_token: PII_REDACTED });
			expect(r.resource_attributes).toEqual({ host: "srv", note: "x@example.com" });
			expect(r.service_name).toBe("svc@corp.example");
			expect(r.severity_text).toBe("warn ops@example.com");
			expect(r.event_name).toBe("evt user@host.invalid");
			expect(r.instrumentation_scope).toBe("scope@lib.example");
		});

		it("scrubs log attributes when body is null (no early return)", () => {
			const r = baseRecord();
			r.body = null;
			r.attributes = { x: "a@b.co" };
			const stats = scrubLogRecord(r);
			expect(r.attributes).toEqual({ x: PII_REDACTED });
			expect(stats.piiReplacements).toBe(1);
		});

		it("scrubs pattern-shaped PII in JSON array body string; does not redact by JSON key alone", () => {
			const r = baseRecord();
			r.body = JSON.stringify([{ password: "hunter2" }, { note: "a@b.co" }]);
			scrubLogRecord(r);
			const parsed = JSON.parse(r.body as string) as [{ password: string }, { note: string }];
			expect(parsed[0].password).toBe("hunter2");
			expect(parsed[1].note).toBe(PII_REDACTED);
		});

		it("leaves sensitive-key object values in JSON body unchanged when no pattern matches", () => {
			const r = baseRecord();
			r.body = JSON.stringify({ password: { nested: true }, note: "ok" });
			scrubLogRecord(r);
			const parsed = JSON.parse(r.body as string) as {
				password: { nested: boolean };
				note: string;
			};
			expect(parsed.password).toEqual({ nested: true });
			expect(parsed.note).toBe("ok");
		});

		it.each([
			["number", 12345],
			["null", null],
		] as const)(
			"leaves sensitive-key %s leaf in JSON body unchanged when no pattern matches",
			(_, leaf) => {
				const r = baseRecord();
				r.body = JSON.stringify({ api_key: leaf, ok: true });
				scrubLogRecord(r);
				const parsed = JSON.parse(r.body as string) as { api_key: number | null; ok: boolean };
				expect(parsed.api_key).toBe(leaf);
				expect(parsed.ok).toBe(true);
			},
		);

		it("scrubs email in nested JSON body string; opaque token values stay unless patterned", () => {
			const r = baseRecord();
			r.body = JSON.stringify({
				outer: { inner: { refresh_token: "rt-secret", label: "x@y.co" } },
			});
			scrubLogRecord(r);
			const parsed = JSON.parse(r.body as string) as {
				outer: { inner: { refresh_token: string; label: string } };
			};
			expect(parsed.outer.inner.refresh_token).toBe("rt-secret");
			expect(parsed.outer.inner.label).toBe(PII_REDACTED);
		});

		it("does not mutate trace_id or span_id", () => {
			const r = baseRecord();
			r.trace_id = "0102030405060708";
			r.span_id = "090909";
			r.trace_flags = 1;
			r.timestamp = 1_700_000_000_000_000;
			r.observed_timestamp = 1_700_000_000_000_001;
			r.body = "user@example.com";
			scrubLogRecord(r);
			expect(r.trace_id).toBe("0102030405060708");
			expect(r.span_id).toBe("090909");
			expect(r.trace_flags).toBe(1);
			expect(r.timestamp).toBe(1_700_000_000_000_000);
			expect(r.observed_timestamp).toBe(1_700_000_000_000_001);
			expect(r.body).toBe(PII_REDACTED);
		});
	});

	// Each rule as RE2 compiles it, with none of RE2's refusals, nor a group of its own.
	describe("RE2 ratchet", () => {
		it.each(PII_RULES.map((rule) => [rule.name, rule.pattern] as const))(
			"rule %s compiles under RE2 and uses no lookaround, backreference, or capture group",
			(_name, pattern) => {
				expect(() => RE2JS.compile(pattern)).not.toThrow();
				expect(pattern).not.toMatch(/\(\?=|\(\?!|\(\?</);
				expect(pattern).not.toMatch(/\\[1-9]/);
				expect(pattern.replace(/\\\(/g, "")).not.toMatch(/\((?!\?)/);
			},
		);
	});
});

describe("the rules run each alone", () => {
	// PostHog's: one alternation, a group a rule, the leftmost match and the earlier rule at a tie.
	const combined = RE2JS.compile(PII_RULES.map((rule) => `(${rule.pattern})`).join("|"));
	function asPostHogScrubs(input: string): { output: string; piiReplacements: number } {
		const matcher = combined.matcher(input);
		const pieces: string[] = [];
		let at = 0;
		let piiReplacements = 0;
		while (matcher.find()) {
			const rule = PII_RULES.findIndex((_, i) => matcher.start(i + 1) >= 0);
			pieces.push(
				input.slice(at, matcher.start()),
				(PII_RULES[rule] as { replacement: string }).replacement,
			);
			at = matcher.end();
			piiReplacements++;
		}
		pieces.push(input.slice(at));
		return { output: pieces.join(""), piiReplacements };
	}

	const stripe = "sk_" + "live_" + "a".repeat(24);
	const jwt = "ey" + "JhbGciOiJIUzI1NiJ9" + "." + "eyJzdWIiOiIxMjMifQ" + "." + "S1gnAtUr3-_x";
	const samples = [
		`Authorization: Bearer ${jwt} end`,
		"a@b.com and c@d.com",
		"x@y.coma@b.com",
		"ab@cd.ef@gh.ij",
		"Bearer cafétoken",
		`x${stripe} ${stripe}x ${stripe}`,
		"foo AKIA" + "IOSFODNN7EXAMPLEX bar AKIA" + "IOSFODNN7EXAMPLE",
		"mail:user@example.com,Bearer   tok==, eyJabcdefghijk.abcd.",
		`bearer ${stripe} BEARER x@y.co`,
		"gh" + "o_" + "a".repeat(30) + "@example.com",
		"xox" + "p-" + "1234567890-abc user@xox" + "b-12345678901.com",
		`${jwt}@example.com ${jwt}`,
		"",
		"no secrets at all",
	];

	it.each(samples.map((sample) => [sample]))("as PostHog's alternation: %j", (sample) => {
		expect(scrubPlainStringWithStats(sample)).toEqual(asPostHogScrubs(sample));
	});

	it("and over a long mixed text", () => {
		const text = samples.join(" ; ").repeat(500);
		expect(scrubPlainStringWithStats(text)).toEqual(asPostHogScrubs(text));
	});
});
