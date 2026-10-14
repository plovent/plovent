/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/__tests__/posthog-exceptions.test.ts.
 *
 * Changed for plovent: the tests drive the `errors()` extension through a
 * test client, where posthog-js drives `PostHogExceptions` through a stub
 * instance: remote config is the client's, and what posthog-js persists is in
 * the extension's own storage. Not ported: exception steps, and the check for
 * posthog-js's own CDN frames (neither is in this library). The release id
 * is the one `@plovent/vite` injects (`_ploventReleaseId`), and posthog-cli's.
 */

import type { KeyValueStore, RemoteConfig, RemoteConfigResult } from "../../src/common/index.ts";
import { buildErrorPropertiesBuilder } from "../../src/errors/exceptions.ts";
import {
	errors,
	type ErrorsOptions,
	type SuppressionRule,
	type SuppressionRuleValue,
} from "../../src/errors/index.ts";
import { createTestClient, InMemoryKeyValueStore } from "../support/test-client.ts";

function createSuppressionRule(
	type: "AND" | "OR" = "OR",
	values: SuppressionRuleValue[] = [
		{
			key: "$exception_types",
			value: ["TypeError", "ReactError"],
			operator: "exact",
			type: "error_tracking_issue_property",
		},
		{
			key: "$exception_values",
			value: "ReactMinified",
			operator: "icontains",
			type: "error_tracking_issue_property",
		},
	],
): SuppressionRule {
	return { type, values };
}

async function harness(
	options: ErrorsOptions = {},
	kv: KeyValueStore = new InMemoryKeyValueStore(),
) {
	const client = createTestClient();
	client.kv = kv;
	const captureMock = vi.spyOn(client, "capture");
	const extension = errors(options);
	await extension.setup(client);
	// processing loaded, as the page's next idle moment loads it: what is caught is sent at once
	await extension.ready();
	return {
		client,
		kv,
		captureMock,
		extension,
		onRemoteConfig: (result: RemoteConfigResult) => client.setRemoteConfigResult(result),
		sendExceptionEvent: (properties: Record<string, unknown>) =>
			extension.sendExceptionEvent(properties),
		buildProperties: (
			input: unknown,
			metadata?: { handled?: boolean; syntheticException?: Error },
		) =>
			buildErrorPropertiesBuilder().buildFromUnknown(input, {
				syntheticException: metadata?.syntheticException,
				mechanism: { handled: metadata?.handled },
			}),
	};
}

type Harness = Awaited<ReturnType<typeof harness>>;

/**
 * What an exception is sent with, as plovent sends it: the visitor's anonymous
 * id beside it (`$anonymous_id`), the test client's.
 */
const withAnonymousId = (properties: object) => ({
	...properties,
	$anonymous_id: "test-anonymous-id",
});

describe("errors: the visitor's anonymous id", () => {
	it("names it on each exception, as it stands when the exception is sent", async () => {
		const sent = await harness();
		sent.sendExceptionEvent({ custom_property: true });
		expect(sent.captureMock).toBeCalledWith("$exception", {
			custom_property: true,
			$anonymous_id: "test-anonymous-id",
		});
		// After a reset the client makes a new one: the next exception names it.
		sent.client.anonymousId = "8f14e45f-ceea-467a-9575-6f4a3f4b9c1d";
		sent.sendExceptionEvent({ custom_property: true });
		expect(sent.captureMock).toHaveBeenLastCalledWith("$exception", {
			custom_property: true,
			$anonymous_id: "8f14e45f-ceea-467a-9575-6f4a3f4b9c1d",
		});
		sent.extension.dispose?.();
	});

	it("keeps one the caller named", async () => {
		const sent = await harness();
		sent.sendExceptionEvent({ $anonymous_id: "their-own" });
		expect(sent.captureMock).toBeCalledWith("$exception", { $anonymous_id: "their-own" });
		sent.extension.dispose?.();
	});
});

describe("errors: sending exceptions", () => {
	let exceptions: Harness;
	let captureMock: Harness["captureMock"];

	beforeEach(async () => {
		exceptions = await harness();
		captureMock = exceptions.captureMock;
	});

	afterEach(() => {
		exceptions.extension.dispose?.();
		vi.useRealTimers();
	});

	describe("onRemoteConfig", () => {
		it("persists the suppression rules", async () => {
			const suppressionRule = createSuppressionRule();
			exceptions.onRemoteConfig({
				ok: true,
				config: {
					errorTracking: { suppressionRules: [suppressionRule] },
				} as unknown as RemoteConfig,
			});
			expect(exceptions.kv.get("$error_tracking_suppression_rules")).toEqual([suppressionRule]);
			// A new page's extension starts with them.
			const next = await harness({}, exceptions.kv);
			next.sendExceptionEvent({ $exception_list: [{ type: "TypeError", value: "x" }] });
			expect(next.captureMock).not.toHaveBeenCalled();
		});

		it("does not overwrite persistence when called with empty config", async () => {
			const suppressionRule = createSuppressionRule();
			exceptions.kv.set({
				$error_tracking_suppression_rules: [suppressionRule],
				$error_tracking_capture_extension_exceptions: true,
			});
			const next = await harness({}, exceptions.kv);

			// Server returned no setting for this feature
			next.onRemoteConfig({ ok: true, config: {} as RemoteConfig });

			expect(next.kv.get("$error_tracking_suppression_rules")).toEqual([suppressionRule]);
			expect(next.kv.get("$error_tracking_capture_extension_exceptions")).toBe(true);
		});

		it("updates persistence when errorTracking key is present", async () => {
			const suppressionRule = createSuppressionRule();
			exceptions.kv.set({
				$error_tracking_suppression_rules: [suppressionRule],
				$error_tracking_capture_extension_exceptions: true,
			});
			const next = await harness({}, exceptions.kv);
			next.onRemoteConfig({
				ok: true,
				config: {
					errorTracking: { suppressionRules: [], captureExtensionExceptions: false },
				} as unknown as RemoteConfig,
			});

			expect(next.kv.get("$error_tracking_suppression_rules")).toEqual([]);
			expect(next.kv.get("$error_tracking_capture_extension_exceptions")).toBe(false);
		});
	});

	describe("sendExceptionEvent", () => {
		it("captures the event when no suppression rules are provided", () => {
			exceptions.sendExceptionEvent({ custom_property: true });
			expect(captureMock).toBeCalledWith("$exception", withAnonymousId({ custom_property: true }));
		});

		it("attaches the injected release id when present", () => {
			const scope = globalThis as { _ploventReleaseId?: unknown };
			scope._ploventReleaseId = "release-row-id";
			try {
				exceptions.sendExceptionEvent({ custom_property: true });
				expect(captureMock).toBeCalledWith(
					"$exception",
					withAnonymousId({
						custom_property: true,
						$release_id: "release-row-id",
					}),
				);
			} finally {
				delete scope._ploventReleaseId;
			}
		});

		it("attaches posthog-cli's release id where @plovent/vite injected none", () => {
			const scope = globalThis as { _posthogReleaseId?: unknown };
			scope._posthogReleaseId = "cli-release-id";
			try {
				exceptions.sendExceptionEvent({ custom_property: true });
				expect(captureMock).toBeCalledWith(
					"$exception",
					withAnonymousId({
						custom_property: true,
						$release_id: "cli-release-id",
					}),
				);
			} finally {
				delete scope._posthogReleaseId;
			}
		});

		it("fails gracefully when capture throws", () => {
			captureMock.mockImplementationOnce(() => {
				throw new Error("capture failed");
			});

			expect(() => exceptions.sendExceptionEvent({ custom_property: true })).not.toThrow();
		});

		test.each([
			["TypeError", "This is a type error"],
			["GenericError", "This is a message that contains a ReactMinified error"],
		])("drops the event if a suppression rule matches", (type, value) => {
			const suppressionRule = createSuppressionRule("OR");
			exceptions.onRemoteConfig({
				ok: true,
				config: {
					errorTracking: { suppressionRules: [suppressionRule] },
				} as unknown as RemoteConfig,
			});
			exceptions.sendExceptionEvent({ $exception_list: [{ type, value }] });
			expect(captureMock).not.toBeCalled();
		});

		it("captures an exception if no $exception_list property exists", () => {
			const suppressionRule = createSuppressionRule("AND");
			exceptions.onRemoteConfig({
				ok: true,
				config: {
					errorTracking: { suppressionRules: [suppressionRule] },
				} as unknown as RemoteConfig,
			});
			exceptions.sendExceptionEvent({ custom_property: true });
			expect(captureMock).toBeCalled();
		});

		it("captures an exception if all rule conditions do not match", () => {
			const suppressionRule = createSuppressionRule("AND");
			exceptions.onRemoteConfig({
				ok: true,
				config: {
					errorTracking: { suppressionRules: [suppressionRule] },
				} as unknown as RemoteConfig,
			});
			exceptions.sendExceptionEvent({
				$exception_list: [{ type: "TypeError", value: "This is a type error" }],
			});
			expect(captureMock).toBeCalled();
		});

		test.each([
			[
				"an operator the SDK does not implement",
				createSuppressionRule("AND", [
					{
						key: "$lib",
						value: "is_not_set",
						operator: "is_not_set",
						type: "event_property",
					} as unknown as SuppressionRuleValue,
				]),
			],
			[
				"a negative operator on a key the SDK cannot resolve",
				createSuppressionRule("OR", [
					{
						key: "$host",
						value: "(\\.|^)posthog\\.com$",
						operator: "not_regex",
						type: "event_property",
					} as unknown as SuppressionRuleValue,
				]),
			],
			["values that are not an array", { type: "AND", values: null } as unknown as SuppressionRule],
		])("captures the exception when a rule uses %s", (_description, suppressionRule) => {
			exceptions.onRemoteConfig({
				ok: true,
				config: {
					errorTracking: { suppressionRules: [suppressionRule] },
				} as unknown as RemoteConfig,
			});
			exceptions.sendExceptionEvent({
				$exception_list: [{ type: "TypeError", value: "This is a type error" }],
			});
			expect(captureMock).toBeCalled();
		});

		it("captures an exception if there are no targets on the rule", () => {
			const suppressionRule = createSuppressionRule("OR", [
				{
					key: "$exception_types",
					value: [],
					operator: "exact",
					type: "error_tracking_issue_property",
				},
			]);
			exceptions.onRemoteConfig({
				ok: true,
				config: {
					errorTracking: { suppressionRules: [suppressionRule] },
				} as unknown as RemoteConfig,
			});
			exceptions.sendExceptionEvent({
				$exception_list: [{ type: "TypeError", value: "This is a type error" }],
			});
			expect(captureMock).toBeCalled();
		});

		it("drops what plovent's own remote config suppresses: an icontains on the message", () => {
			// plovent sends rules in PostHog's shape (`clientSuppressionRules` in @plovent/error-tracking).
			exceptions.onRemoteConfig({
				ok: true,
				config: {
					errorTracking: {
						autocaptureExceptions: false,
						suppressionRules: [
							{
								type: "AND",
								values: [
									{
										key: "$exception_values",
										type: "event",
										operator: "icontains",
										value: ["resizeobserver"],
									},
								],
							},
						],
					},
				} as unknown as RemoteConfig,
			});
			exceptions.sendExceptionEvent({
				$exception_list: [{ type: "Error", value: "ResizeObserver loop limit exceeded" }],
			});
			expect(captureMock).not.toBeCalled();
		});

		describe("Extension exceptions", () => {
			it.each([
				["chrome", "chrome-extension://abc/content.js"],
				["firefox", "moz-extension://abc/content.js"],
				["safari", "safari-extension:abc/content.js"],
				["safari web", "safari-web-extension:abc/content.js"],
			])(
				"does not capture exceptions with frames from %s extensions by default",
				(_browser, filename) => {
					const frame = { filename, platform: "javascript:web" };
					const exception = { stacktrace: { frames: [frame], type: "raw" } };
					exceptions.sendExceptionEvent({ $exception_list: [exception] });
					expect(captureMock).not.toHaveBeenCalled();
				},
			);

			it("captures exceptions from the page even when a filename merely mentions an extension", () => {
				const frame = {
					filename: "https://example.com/moz-extension://not-really.js",
					platform: "javascript:web",
				};
				const exception = { stacktrace: { frames: [frame], type: "raw" } };
				exceptions.sendExceptionEvent({ $exception_list: [exception] });
				expect(captureMock).toBeCalledWith(
					"$exception",
					withAnonymousId({ $exception_list: [exception] }),
				);
			});

			it("captures extension exceptions when enabled", () => {
				exceptions.onRemoteConfig({
					ok: true,
					config: {
						errorTracking: { captureExtensionExceptions: true },
					} as unknown as RemoteConfig,
				});
				const frame = { filename: "chrome-extension://", platform: "javascript:web" };
				const exception = { stacktrace: { frames: [frame], type: "raw" } };
				exceptions.sendExceptionEvent({ $exception_list: [exception] });
				expect(captureMock).toBeCalledWith(
					"$exception",
					withAnonymousId({ $exception_list: [exception] }),
				);
			});

			it("captures extension exceptions when the options say so, whatever the project says", async () => {
				const kept = await harness({ captureExtensionExceptions: true });
				kept.onRemoteConfig({
					ok: true,
					config: {
						errorTracking: { captureExtensionExceptions: false },
					} as unknown as RemoteConfig,
				});
				const frame = { filename: "chrome-extension://abc/content.js", platform: "javascript:web" };
				const exception = { stacktrace: { frames: [frame], type: "raw" } };
				kept.sendExceptionEvent({ $exception_list: [exception] });
				expect(kept.captureMock).toBeCalledWith(
					"$exception",
					withAnonymousId({ $exception_list: [exception] }),
				);
			});

			it("does not capture Safari extension exceptions with only masked frames", () => {
				// uBlock Origin Lite content script: Safari masks every frame filename.
				const exception = {
					type: "TypeError",
					value: "undefined is not an object (evaluating 'isolatedAPI.contexts.topHostname')",
					stacktrace: {
						frames: [
							{
								filename: "webkit-masked-url://hidden/",
								function: "global code",
								platform: "javascript:web",
								in_app: false,
							},
							{
								filename: "webkit-masked-url://hidden/",
								function: "uBOL_cssSpecific",
								platform: "javascript:web",
								in_app: false,
							},
						],
						type: "raw",
					},
				};
				exceptions.sendExceptionEvent({ $exception_list: [exception] });
				expect(captureMock).not.toHaveBeenCalled();
			});

			it.each([
				["NoResponse", "No response from target"],
				["NoResponse", ""],
				["Error", "No response from target"],
			])("does not capture masked Safari extension messaging failures: %s / %s", (type, value) => {
				const exception = {
					type,
					value,
					stacktrace: {
						frames: [
							{
								filename: "webkit-masked-url://hidden/",
								function: "global code",
								platform: "javascript:web",
								in_app: true,
							},
						],
						type: "raw",
					},
				};
				exceptions.sendExceptionEvent({ $exception_list: [exception] });
				expect(captureMock).not.toHaveBeenCalled();
			});

			it.each([
				["ReferenceError", "Can't find variable: handleNoResponse"],
				["Error", "No response from target server after 30 seconds"],
			])(
				"captures masked application errors that only mention a messaging signature: %s / %s",
				(type, value) => {
					const error = new Error(value);
					error.name = type;
					error.stack = "applicationEval@webkit-masked-url://hidden/:1:1";
					const properties = exceptions.buildProperties(error);
					expect(properties.$exception_list[0]).toMatchObject({
						type,
						value,
						stacktrace: { frames: [{ filename: "webkit-masked-url://hidden/" }] },
					});
					exceptions.sendExceptionEvent(properties as unknown as Record<string, unknown>);
					expect(captureMock).toBeCalledWith("$exception", withAnonymousId(properties));
				},
			);

			it("captures ambiguous masked-only application exceptions", () => {
				// Safari also masks blob, eval'd, and injected application code, so the masked URL
				// is not sufficient evidence that the exception came from a browser extension.
				const frame = {
					filename: "webkit-masked-url://hidden/",
					function: "applicationEval",
					platform: "javascript:web",
					in_app: false,
				};
				const exception = {
					type: "Error",
					value: "application failure",
					stacktrace: { frames: [frame], type: "raw" },
				};
				exceptions.sendExceptionEvent({ $exception_list: [exception] });
				expect(captureMock).toBeCalledWith(
					"$exception",
					withAnonymousId({ $exception_list: [exception] }),
				);
			});

			it("does not capture Safari extension exceptions with only masked frames marked in_app", () => {
				// The Sentry integration forwards Sentry's `in_app: true` for every browser frame,
				// and Sentry does not rewrite the masked scheme, so a masked-only stack arrives with
				// in_app: true. The masked frame must not count as the page's own code.
				const exception = {
					type: "TypeError",
					value: "undefined is not an object (evaluating 'isolatedAPI.contexts.topHostname')",
					stacktrace: {
						frames: [
							{
								filename: "webkit-masked-url://hidden/",
								function: "global code",
								platform: "javascript:web",
								in_app: true,
							},
							{
								filename: "webkit-masked-url://hidden/",
								function: "uBOL_cssSpecific",
								platform: "javascript:web",
								in_app: true,
							},
						],
						type: "raw",
					},
				};
				exceptions.sendExceptionEvent({ $exception_list: [exception] });
				expect(captureMock).not.toHaveBeenCalled();
			});

			it.each([
				["TypeError", "first-party error"],
				["NoResponse", "No response from target"],
			])("captures mixed masked and page frames: %s / %s", (type, value) => {
				const exception = {
					type,
					value,
					stacktrace: {
						frames: [
							{
								filename: "webkit-masked-url://hidden/",
								platform: "javascript:web",
								in_app: false,
							},
							{ filename: "https://example.com/app.js", platform: "javascript:web", in_app: true },
						],
						type: "raw",
					},
				};
				exceptions.sendExceptionEvent({ $exception_list: [exception] });
				expect(captureMock).toBeCalledWith(
					"$exception",
					withAnonymousId({ $exception_list: [exception] }),
				);
			});

			it("captures Safari extension exceptions when enabled", () => {
				exceptions.onRemoteConfig({
					ok: true,
					config: {
						errorTracking: { captureExtensionExceptions: true },
					} as unknown as RemoteConfig,
				});
				const frame = {
					filename: "webkit-masked-url://hidden/",
					platform: "javascript:web",
					in_app: false,
				};
				const exception = {
					type: "NoResponse",
					value: "No response from target",
					stacktrace: { frames: [frame], type: "raw" },
				};
				exceptions.sendExceptionEvent({ $exception_list: [exception] });
				expect(captureMock).toBeCalledWith(
					"$exception",
					withAnonymousId({ $exception_list: [exception] }),
				);
			});
		});

		describe("Injected browser script exceptions", () => {
			const pageFrame = {
				filename: "https://example.com/project/566302/sessions/index.js",
				platform: "javascript:web",
			};

			it.each([
				["Firefox for iOS", { type: "ReferenceError", value: "Can't find variable: __firefox__" }],
				[
					"Chrome for iOS",
					{
						type: "TypeError",
						value: "undefined is not an object (evaluating 'window.__gCrWeb.something')",
					},
				],
			])(
				"does not capture exceptions thrown by %s injected scripts",
				(_browser, exceptionFields) => {
					const exception = {
						...exceptionFields,
						stacktrace: { frames: [pageFrame], type: "raw" },
					};
					exceptions.sendExceptionEvent({ $exception_list: [exception] });
					expect(captureMock).not.toHaveBeenCalled();
				},
			);

			it("captures the exception when the value does not reference an injected global", () => {
				const exception = {
					type: "ReferenceError",
					value: "something is not defined",
					stacktrace: { frames: [pageFrame], type: "raw" },
				};
				exceptions.sendExceptionEvent({ $exception_list: [exception] });
				expect(captureMock).toBeCalledWith(
					"$exception",
					withAnonymousId({ $exception_list: [exception] }),
				);
			});

			it("captures injected browser script exceptions when extension capture is enabled", () => {
				exceptions.onRemoteConfig({
					ok: true,
					config: {
						errorTracking: { captureExtensionExceptions: true },
					} as unknown as RemoteConfig,
				});
				const exception = {
					type: "ReferenceError",
					value: "Can't find variable: __firefox__",
					stacktrace: { frames: [pageFrame], type: "raw" },
				};
				exceptions.sendExceptionEvent({ $exception_list: [exception] });
				expect(captureMock).toBeCalledWith(
					"$exception",
					withAnonymousId({ $exception_list: [exception] }),
				);
			});
		});
	});
});

describe("errors: captureException", () => {
	it("sends a handled exception with its stack and the properties given", async () => {
		const { extension, captureMock } = await harness();
		const error = new Error("checkout failed");
		extension.captureException(error, { order: 42 });
		expect(captureMock).toHaveBeenCalledTimes(1);
		const [event, properties] = captureMock.mock.calls[0]!;
		expect(event).toBe("$exception");
		expect(properties).toMatchObject({
			order: 42,
			$exception_level: "error",
			$exception_list: [
				{
					type: "Error",
					value: "checkout failed",
					mechanism: { type: "generic", handled: true, synthetic: false },
				},
			],
		});
		const frames = (
			properties as { $exception_list: Array<{ stacktrace?: { frames?: unknown[] } }> }
		).$exception_list[0]?.stacktrace?.frames;
		expect(frames?.length).toBeGreaterThan(0);
	});

	it("never throws, whatever is thrown in", async () => {
		const { extension, captureMock } = await harness();
		const hostile = {
			get message(): string {
				throw new Error("unreadable");
			},
		};
		expect(() => extension.captureException(hostile)).not.toThrow();
		expect(() => extension.captureException(undefined)).not.toThrow();
		expect(captureMock).toHaveBeenCalled();
	});

	it("sends nothing once disposed", async () => {
		const { extension, captureMock } = await harness();
		extension.dispose?.();
		extension.captureException(new Error("late"));
		extension.sendExceptionEvent({ $exception_list: [] });
		expect(captureMock).not.toHaveBeenCalled();
	});
});
