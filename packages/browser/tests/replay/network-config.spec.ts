/**
 * What a recording keeps of a network request: the integrator's and remote
 * config's switches, headers that carry credentials redacted, bodies that
 * might hold secrets, cards or social security numbers redacted, nothing over
 * 1 MB, and none of the client's own requests.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/__tests__/extensions/replay/config.test.ts.
 *
 * Changed for Plovent: options come from `sessionReplay()`, not posthog-js's
 * config; a switch neither side sets reads `false`, where posthog-js leaves
 * it `undefined`; the client's own requests are those under its configured
 * hosts (`isIngestionEndpoint`), so a page's own `/s/` or `/i/` paths are
 * kept, where posthog-js drops any; and posthog-js's deprecated
 * `maskNetworkRequestFn` and its dated defaults are not ported, nor their tests.
 */

import {
	buildNetworkRequestOptions,
	type NetworkCaptureOptions,
} from "../../src/replay/network-config.ts";
import type { CapturedNetworkRequest } from "../../src/replay/network-types.ts";

const build = (
	remote: Parameters<typeof buildNetworkRequestOptions>[1] = {},
	options: NetworkCaptureOptions = {},
	isIngestionEndpoint?: (url: string) => boolean,
) => buildNetworkRequestOptions(options, remote, isIngestionEndpoint);

const request = (fields: Partial<CapturedNetworkRequest>) =>
	fields as Partial<CapturedNetworkRequest> as CapturedNetworkRequest;

const DEFAULT_DENY_LIST = [
	".lr-ingest.io",
	".ingest.sentry.io",
	".clarity.ms",
	"google-analytics.com",
	"analytics.google.com",
	"nr-data.net",
	"datadoghq.com",
	"datadoghq.eu",
	"ddog-gov.com",
	"segment.io",
	"rudderstack.com",
	"amplitude.com",
	"mixpanel.com",
	"hotjar.com",
	"hotjar.io",
	"fullstory.com",
];

describe("config", () => {
	describe("network request options", () => {
		describe("maskRequestFn", () => {
			it("can enable header recording remotely", () => {
				const networkOptions = build({ recordHeaders: true });
				expect(networkOptions.recordHeaders).toBe(true);
				expect(networkOptions.recordBody).toBe(false);
			});

			it("can enable body recording remotely", () => {
				const networkOptions = build({ recordBody: true });
				expect(networkOptions.recordHeaders).toBe(false);
				expect(networkOptions.recordBody).toBe(true);
			});

			it("client can force disable recording", () => {
				const networkOptions = build(
					{ recordHeaders: true, recordBody: true, recordPerformance: true },
					{ recordHeaders: false, recordBody: false, capturePerformance: false },
				);
				expect(networkOptions.recordHeaders).toBe(false);
				expect(networkOptions.recordBody).toBe(false);
				expect(networkOptions.recordPerformance).toBe(false);
				expect(networkOptions.recordInitialRequests).toBe(false);
			});

			it("should cope with no headers when even if no other config is set", () => {
				const networkOptions = build();
				const cleaned = networkOptions.maskRequestFn(
					request({ name: "something", requestHeaders: undefined }),
				);
				expect(cleaned).toEqual({ name: "something", requestHeaders: undefined });
			});

			it("redacts denied request and response headers, including credential-shaped custom names", () => {
				const networkOptions = build();
				const cleaned = networkOptions.maskRequestFn(
					request({
						name: "something",
						requestHeaders: {
							"x-gist-encoded-user-token": "abc",
							"content-type": "application/json",
						},
						responseHeaders: {
							"set-cookie": "session=secret",
							"x-session-id": "xyz",
							"content-type": "application/json",
						},
					}),
				);
				expect(cleaned).toEqual({
					name: "something",
					requestHeaders: {
						"x-gist-encoded-user-token": "redacted",
						"content-type": "application/json",
					},
					responseHeaders: {
						"set-cookie": "redacted",
						"x-session-id": "redacted",
						"content-type": "application/json",
					},
				});
			});

			it.each([
				["a page's own API call", "https://app.example.com/api/feature_flag/", false],
				["the client's /s/", "https://ingest.example.com/posthog/s/?_=123", true],
				["the client's events", "https://ingest.example.com/posthog/i/v0/e/?_=123", true],
				["the client's flags", "https://flags.example.com/flags/?v=3", true],
				["a page's own /s/ path", "https://app.example.com/s/?_=123", false],
			])("leaves out the client's own requests, not %s", (_name, url, ingestion) => {
				const hosts = ["https://ingest.example.com/posthog", "https://flags.example.com"];
				const networkOptions = build({}, {}, (candidate) =>
					hosts.some((host) => candidate.startsWith(`${host}/`)),
				);
				const kept = networkOptions.maskRequestFn(request({ name: url }));
				expect(kept).toEqual(ingestion ? undefined : { name: url });
			});

			it("ignores rewritten ingestion paths identified by the request router", () => {
				const networkOptions = build({}, {}, (url) => new URL(url).pathname === "/custom-replay/");
				expect(
					networkOptions.maskRequestFn(
						request({ name: "https://proxy.example.com/custom-replay/?compression=gzip-js" }),
					),
				).toBeUndefined();
			});

			it("redacts large request body", () => {
				const networkOptions = build();
				const cleaned = networkOptions.maskRequestFn(
					request({
						name: "something",
						requestHeaders: {
							"content-type": "application/json",
							"content-length": "1000001",
						},
						requestBody: "something very large",
					}),
				);
				expect(cleaned).toEqual({
					name: "something",
					requestHeaders: {
						"content-type": "application/json",
						"content-length": "1000001",
					},
					requestBody: "[SessionRecording] Request body too large to record (1000001 bytes)",
				});
			});

			it("redacts large response body", () => {
				const networkOptions = build();
				const cleaned = networkOptions.maskRequestFn(
					request({
						name: "something",
						responseHeaders: {
							"content-type": "application/json",
							"content-length": "1000001",
						},
						responseBody: "something very large",
					}),
				);
				expect(cleaned).toEqual({
					name: "something",
					responseHeaders: {
						"content-type": "application/json",
						"content-length": "1000001",
					},
					responseBody: "[SessionRecording] Response body too large to record (1000001 bytes)",
				});
			});

			it("no need to redact small payload when there is no content length header", () => {
				const networkOptions = build();
				const cleaned = networkOptions.maskRequestFn(
					request({
						name: "something",
						requestHeaders: { "content-type": "application/json" },
						requestBody: "some body that has no content length",
					}),
				);
				expect(cleaned).toEqual({
					name: "something",
					requestHeaders: { "content-type": "application/json" },
					requestBody: "some body that has no content length",
				});
			});

			it("can redact large payload when there is no content length header", () => {
				const networkOptions = build();
				const cleaned = networkOptions.maskRequestFn(
					request({
						name: "something",
						requestHeaders: { "content-type": "application/json" },
						requestBody: "a".repeat(1000001),
					}),
				);
				expect(cleaned).toEqual({
					name: "something",
					requestHeaders: { "content-type": "application/json" },
					requestBody: "[SessionRecording] Request body too large to record (1000001 bytes)",
				});
			});
		});

		describe("payloadHostDenyList", () => {
			it("uses a default when none provided", () => {
				expect(build().payloadHostDenyList).toEqual(DEFAULT_DENY_LIST);
			});

			it("adds to the default when deny list is provided", () => {
				expect(build({ payloadHostDenyList: ["wat", "huh"] }).payloadHostDenyList).toEqual([
					"wat",
					"huh",
					...DEFAULT_DENY_LIST,
				]);
			});
		});

		describe("streamNetworkBody", () => {
			it("defaults to false when no explicit config", () => {
				expect(build().streamNetworkBody).toBe(false);
			});

			it("is true when streamNetworkBody is set explicitly", () => {
				expect(build({}, { streamNetworkBody: true }).streamNetworkBody).toBe(true);
			});
		});
	});

	describe("masking/privacy", () => {
		it("should remove the Authorization header from requests even if no other config is set", () => {
			const cleaned = build().maskRequestFn(
				request({
					name: "something",
					requestHeaders: { Authorization: "Bearer 123", "content-type": "application/json" },
				}),
			);
			expect(cleaned).toEqual({
				name: "something",
				requestHeaders: { Authorization: "redacted", "content-type": "application/json" },
			});
		});

		it("can amend the provided object", () => {
			const networkOptions = build(
				{},
				{
					maskCapturedNetworkRequestFn: (data) => {
						data.name = "changed";
						return data;
					},
				},
			);
			expect(networkOptions.maskRequestFn(request({ name: "something" }))).toEqual({
				name: "changed",
			});
		});

		it("should remove the Authorization header from requests even when a mask request fn is set", () => {
			const networkOptions = build(
				{},
				{
					maskCapturedNetworkRequestFn: (data) => ({
						...data,
						requestHeaders: { ...data.requestHeaders, "content-type": "edited" },
					}),
				},
			);
			const cleaned = networkOptions.maskRequestFn(
				request({
					name: "something",
					requestHeaders: { Authorization: "Bearer 123", "content-type": "application/json" },
				}),
			);
			expect(cleaned).toEqual({
				name: "something",
				requestHeaders: { Authorization: "redacted", "content-type": "edited" },
			});
		});

		it("should redact password when no masking config is set", () => {
			const cleaned = build().maskRequestFn(
				request({
					name: "something",
					requestHeaders: { Authorization: "Bearer 123", "content-type": "application/json" },
					requestBody: "some body with password",
					responseBody: "some body with password",
				}),
			);
			expect(cleaned).toEqual({
				name: "something",
				requestHeaders: { Authorization: "redacted", "content-type": "application/json" },
				requestBody: "[SessionRecording] Request body redacted as might contain: password",
				responseBody: "[SessionRecording] Response body redacted as might contain: password",
			});
		});

		it("mask request fn replaces scrubPayload functionality", () => {
			const networkOptions = build(
				{},
				{
					maskCapturedNetworkRequestFn: (data) => ({
						...data,
						requestHeaders: { ...data.requestHeaders, "content-type": "edited" },
						requestBody: "the provided function ran",
					}),
				},
			);
			const cleaned = networkOptions.maskRequestFn(
				request({
					name: "something",
					requestHeaders: { Authorization: "Bearer 123", "content-type": "application/json" },
					requestBody: "the original value",
					responseBody: "the original value",
				}),
			);
			expect(cleaned).toEqual({
				name: "something",
				requestHeaders: { Authorization: "redacted", "content-type": "edited" },
				requestBody: "the provided function ran",
				responseBody: "the original value",
			});
		});

		it("case insensitively removes headers on the deny list", () => {
			const cleaned = build().maskRequestFn(
				request({
					name: "something",
					requestHeaders: { AuThOrIzAtIoN: "Bearer 123", "content-type": "application/json" },
				}),
			);
			expect(cleaned).toEqual({
				name: "something",
				requestHeaders: { AuThOrIzAtIoN: "redacted", "content-type": "application/json" },
			});
		});

		it.each([
			["timestamp", '{"version":"1785400913428"}'],
			[
				"UUID containing an SSN-shaped substring",
				'{"personalizationOptionId":"a2086e30-2564-40d2-b260-074641cd3b89"}',
			],
		])("does not redact a network body containing a %s", (_description, body) => {
			const cleaned = build().maskRequestFn(
				request({ name: "something", requestBody: body, responseBody: body }),
			);
			expect(cleaned).toEqual({ name: "something", requestBody: body, responseBody: body });
		});

		it("does not capture SSN data in network bodies", () => {
			const cleaned = build().maskRequestFn(
				request({
					name: "something",
					requestBody: '{"ssn":"123-45-6789"}',
					responseBody: '{"ssn":"123456789"}',
				}),
			);
			expect(cleaned).toEqual({
				name: "something",
				requestBody: "[SessionRecording] Request body redacted",
				responseBody: "[SessionRecording] Response body redacted",
			});
		});

		it("does not capture CC data", () => {
			const cleaned = build().maskRequestFn(
				request({
					name: "something",
					requestHeaders: { Authorization: "Bearer 123", "content-type": "application/json" },
					requestBody: "take payment with CC 4242 4242 4242 4242",
					responseBody: "take payment with CC 4242 4242 4242 4242",
				}),
			);
			expect(cleaned).toEqual({
				name: "something",
				requestHeaders: { Authorization: "redacted", "content-type": "application/json" },
				requestBody: "[SessionRecording] Request body redacted",
				responseBody: "[SessionRecording] Response body redacted",
			});
		});

		it("applies initial URL rewrites from the user mask fn", () => {
			const networkOptions = build(
				{},
				{
					maskCapturedNetworkRequestFn: (data) => ({
						...data,
						name: data.name.replace("token=secret", "token=[MASKED]"),
					}),
				},
			);
			const cleaned = networkOptions.maskRequestFn(
				request({
					name: "https://example.com/page?token=secret",
					method: undefined,
					isInitial: true,
				}),
			);
			expect(cleaned).toEqual({
				name: "https://example.com/page?token=[MASKED]",
				method: undefined,
				isInitial: true,
			});
		});

		it("retains URL-less required metadata when the user intentionally filters an initial entry", () => {
			const networkOptions = build({}, { maskCapturedNetworkRequestFn: () => null });
			const cleaned = networkOptions.maskRequestFn(
				request({
					name: "https://example.com/page?token=secret",
					entryType: "navigation",
					startTime: 10,
					duration: 20,
					isInitial: true,
					requestHeaders: { "x-customer-secret": "secret" },
					requestBody: "secret request",
					responseHeaders: { "x-customer-secret": "secret" },
					responseBody: "secret response",
					serverTiming: [{ name: "customer-secret", description: "customer-secret", duration: 1 }],
				} as Partial<CapturedNetworkRequest>),
			);
			expect(cleaned).toEqual({
				name: "",
				entryType: "navigation",
				startTime: 10,
				duration: 20,
				endTime: undefined,
				timeOrigin: undefined,
				timestamp: undefined,
				isInitial: true,
			});
		});

		it("does not treat initial methodless metadata as a GET request", () => {
			const maskCapturedNetworkRequestFn = vi.fn((data: CapturedNetworkRequest) =>
				data.method === "GET" ? data : undefined,
			);
			const networkOptions = build({}, { maskCapturedNetworkRequestFn });

			const initial = networkOptions.maskRequestFn(
				request({
					name: "https://example.com/page?token=secret",
					method: undefined,
					isInitial: true,
				}),
			);
			const nonInitial = networkOptions.maskRequestFn(
				request({ name: "https://example.com/api", method: "POST" }),
			);

			expect(maskCapturedNetworkRequestFn).toHaveBeenCalledTimes(2);
			expect(initial).toEqual({
				name: "",
				entryType: undefined,
				startTime: undefined,
				duration: undefined,
				endTime: undefined,
				timeOrigin: undefined,
				timestamp: undefined,
				isInitial: true,
			});
			expect(nonInitial).toBeUndefined();
		});

		it("runs enforced cleaning before the user mask fn for initial entries", () => {
			const maskCapturedNetworkRequestFn = vi.fn((data: CapturedNetworkRequest) => data);
			const networkOptions = build({}, { maskCapturedNetworkRequestFn });

			const cleaned = networkOptions.maskRequestFn(
				request({
					name: "something",
					isInitial: true,
					requestHeaders: {
						Authorization: "Bearer 123",
						"content-type": "application/json",
						"content-length": "1000001",
					},
					requestBody: "secret request",
					responseHeaders: {
						"set-cookie": "session=secret",
						"content-type": "application/json",
						"content-length": "1000001",
					},
					responseBody: "secret response",
				}),
			);

			expect(maskCapturedNetworkRequestFn).toHaveBeenCalledWith({
				name: "something",
				isInitial: true,
				requestHeaders: {
					Authorization: "redacted",
					"content-type": "application/json",
					"content-length": "1000001",
				},
				requestBody: "[SessionRecording] Request body too large to record (1000001 bytes)",
				responseHeaders: {
					"set-cookie": "redacted",
					"content-type": "application/json",
					"content-length": "1000001",
				},
				responseBody: "[SessionRecording] Response body too large to record (1000001 bytes)",
			});
			expect(cleaned).toEqual(maskCapturedNetworkRequestFn.mock.calls[0]?.[0]);
		});

		it("does not preserve an initial ingestion request", () => {
			const maskCapturedNetworkRequestFn = vi.fn((data: CapturedNetworkRequest) => data);
			const networkOptions = build({}, { maskCapturedNetworkRequestFn }, (url) =>
				url.startsWith("https://example.com/ingest/"),
			);

			const cleaned = networkOptions.maskRequestFn(
				request({ name: "https://example.com/ingest/s/?token=secret", isInitial: true }),
			);

			expect(cleaned).toBeUndefined();
			expect(maskCapturedNetworkRequestFn).not.toHaveBeenCalled();
		});
	});
});
