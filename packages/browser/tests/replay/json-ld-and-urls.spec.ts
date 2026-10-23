/**
 * @vitest-environment jsdom
 * @vitest-environment-options {"runScripts": "outside-only"}
 *
 * The recorder's JSON-LD capture, where the integrator asks for it, and the
 * URLs a recording keeps: its meta events', its page views', its
 * `$snapshot_host` and its JSON-LD's, each masked as the integrator says.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/__tests__/extensions/replay/lazy-sessionrecording.test.ts,
 * its JSON-LD tests under "recording", "URL masking with
 * maskCapturedNetworkRequestFn" and "$snapshot_host stamping".
 *
 * Changed for Plovent: the settings are `sessionReplay()`'s options
 * (`captureJsonLd`, `maskPersonalDataProperties`,
 * `customPersonalDataProperties`, `disableCaptureUrlHashes`,
 * `maskCapturedNetworkRequestFn`), not posthog-js's config; a masking
 * callback that throws keeps no URL, wherever it is called; and posthog-js's
 * deprecated `maskNetworkRequestFn`, and the integrator's own
 * `slimDOMOptions`, are not ported, nor their tests.
 */

import { CONFIG, fakeClient, fakeRrweb, fullSnapshot, meta } from "./support.ts";
import type { SessionReplayOptions } from "../../src/replay/config.ts";
import { SessionRecorder } from "../../src/replay/recorder.ts";
import { ALL_PARTS } from "./parts-support.ts";

type Recorder = SessionRecorder & Record<string, any>;

const custom = (tag: string, payload: unknown = {}, timestamp = Date.now()) =>
	({ type: 5, data: { tag, payload }, timestamp }) as never;
const incremental = (source: number) =>
	({ type: 3, data: { source }, timestamp: Date.now() }) as never;

/** A recorder whose rrweb hands custom events back to it, as rrweb does. */
function setup(options: SessionReplayOptions = {}, config: Partial<typeof CONFIG> = {}) {
	const fake = fakeClient();
	const rrweb = fakeRrweb({ quiet: true });
	vi.mocked(rrweb.record.addCustomEvent).mockImplementation((tag: string, payload: unknown) => {
		rrweb.emit(custom(tag, payload));
	});
	const recorder = new SessionRecorder(
		fake.client,
		{ compressEvents: false, ...options },
		true,
		rrweb.record,
		ALL_PARTS,
	) as Recorder;
	recorder.start({ ...CONFIG, ...config });
	recorder["_holdFlushUntilInteraction"] = false;
	const buffered = () => recorder["_buffer"].data as Array<Record<string, any>>;
	const jsonLd = () =>
		buffered().filter((event) => event.type === 5 && event.data.tag === "$json_ld");
	const shipped = () =>
		fake.sent.flatMap((request) =>
			request.events.flatMap((event) => event.properties.$snapshot_data),
		);
	return { fake, rrweb, recorder, buffered, jsonLd, shipped };
}

function jsonLdScript(value: unknown): HTMLScriptElement {
	const script = document.createElement("script");
	script.type = "application/ld+json";
	script.textContent = JSON.stringify(value);
	document.body.appendChild(script);
	return script;
}

const navigate = (url: string) => window.history.pushState({}, "", url);

afterEach(() => {
	document.body.replaceChildren();
	navigate("/");
});

describe("JSON-LD", () => {
	it("removes scripts from snapshots when JSON-LD capture is enabled", () => {
		const { rrweb } = setup({ captureJsonLd: true });
		expect(rrweb.options?.slimDOMOptions).toEqual({ script: true });
	});

	it("does not emit JSON-LD by default, nor touch snapshots' scripts", async () => {
		jsonLdScript({ "@context": "https://schema.org", "@type": "Product", name: "Camera" });
		const { rrweb, jsonLd } = setup();
		rrweb.emit(meta());
		await Promise.resolve();
		expect(jsonLd()).toEqual([]);
		expect(rrweb.options?.slimDOMOptions).toEqual({});
	});

	it("emits sanitized JSON-LD only while capture is enabled", async () => {
		const target = document.createElement("div");
		target.id = "product-123";
		document.body.appendChild(target);
		jsonLdScript({
			"@context": "https://schema.org",
			"@type": "Product",
			"@id": "https://example.com/products/123#product-123",
			name: "Camera",
			email: "private@example.com",
		});
		const { recorder, rrweb, jsonLd } = setup({ captureJsonLd: true });
		vi.mocked(rrweb.record.mirror.getId).mockReturnValue?.(1);

		// nothing before rrweb has emitted
		expect(jsonLd()).toEqual([]);
		rrweb.emit(meta());
		await Promise.resolve();
		expect(jsonLd().map((event) => event.data.payload)).toEqual([
			{
				"@context": "https://schema.org",
				"@type": "Product",
				"@id": "product-123",
				name: "Camera",
			},
		]);
		expect(jsonLd()[0]?.data.href).toBe(window.location.href);

		// another snapshot does not repeat what did not change
		rrweb.emit(fullSnapshot());
		rrweb.emit(fullSnapshot());
		await Promise.resolve();
		expect(jsonLd()).toHaveLength(1);

		recorder["_options"].captureJsonLd = false;
		jsonLdScript({ "@context": "https://schema.org", "@type": "Product", name: "After disable" });
		await Promise.resolve();
		await Promise.resolve();
		expect(jsonLd().some((event) => event.data.payload.name === "After disable")).toBe(false);
	});

	it("emits the latest JSON-LD after returning from idle", async () => {
		const script = jsonLdScript({
			"@context": "https://schema.org",
			"@type": "Product",
			name: "Before idle",
		});
		const { recorder, rrweb, jsonLd } = setup({ captureJsonLd: true });
		rrweb.emit(meta());
		await Promise.resolve();

		recorder["_isIdle"] = true;
		recorder["_lastActivityTimestamp"] = Date.now();
		script.textContent = JSON.stringify({
			"@context": "https://schema.org",
			"@type": "Product",
			name: "After idle",
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(jsonLd().some((event) => event.data.payload.name === "After idle")).toBe(false);

		// a user's input ends the idle, and the scan after it catches up
		rrweb.emit({
			type: 3,
			data: { source: 2, type: 2, id: 1, x: 1, y: 1 },
			timestamp: Date.now(),
		} as never);
		await Promise.resolve();
		await Promise.resolve();
		expect(jsonLd().some((event) => event.data.payload.name === "After idle")).toBe(true);
	});

	it("restores JSON-LD after a pending-trigger snapshot truncates the buffer", async () => {
		jsonLdScript({ "@context": "https://schema.org", "@type": "Product", name: "Camera" });
		const { recorder, rrweb, buffered } = setup({ captureJsonLd: true });
		rrweb.emit(meta());
		await Promise.resolve();

		const pendingTrigger = vi
			.spyOn(recorder["_strategy"] as any, "hasPendingTriggers")
			.mockReturnValue(true);
		try {
			rrweb.emit({
				...meta(),
				data: { href: "https://test.com/second", width: 1, height: 1 },
			} as never);
			rrweb.emit(fullSnapshot());
			await Promise.resolve();

			const events = buffered();
			const fullSnapshotIndex = events.findIndex((event) => event.type === 2);
			const jsonLdIndexes = events
				.map((event, index) => (event.type === 5 && event.data.tag === "$json_ld" ? index : -1))
				.filter((index) => index >= 0);
			expect(events[0]?.type).toBe(4);
			expect(jsonLdIndexes).toHaveLength(1);
			expect(jsonLdIndexes[0]).toBeGreaterThan(fullSnapshotIndex);
		} finally {
			pendingTrigger.mockRestore();
		}
	});

	it.each([
		["default", false, undefined, "/private?secret=<masked>#fragment"],
		[
			"modern",
			true,
			(url: string) => url.replace("/private", "/public"),
			"/public?secret=<masked>",
		],
		["reject", true, () => undefined, undefined],
		[
			"throw",
			true,
			() => {
				throw new Error("masking failed");
			},
			undefined,
		],
	] as const)(
		"applies %s URL masking to JSON-LD events",
		(_masking, stripHash, rewrite, expectedPath) => {
			const { rrweb, jsonLd } = setup({
				captureJsonLd: true,
				disableCaptureUrlHashes: stripHash,
				maskPersonalDataProperties: true,
				customPersonalDataProperties: ["secret"],
				...(rewrite
					? {
							maskCapturedNetworkRequestFn: (request) => {
								const name = rewrite(request.name);
								return name ? { ...request, name } : undefined;
							},
						}
					: {}),
			});
			navigate("/private?secret=hidden#fragment");
			const payload = { "@context": "https://schema.org", "@type": "Product" };
			rrweb.emit(custom("$json_ld", payload));
			const [event] = jsonLd();
			expect(event?.data.payload).toEqual(payload);
			expect(event?.data.href).toBe(
				expectedPath === undefined ? undefined : `${window.location.origin}${expectedPath}`,
			);
		},
	);
});

describe("URL masking", () => {
	it("masks personal data query params and hashes in rrweb meta URLs", () => {
		const { rrweb, recorder, shipped } = setup({
			maskPersonalDataProperties: true,
			disableCaptureUrlHashes: true,
		});
		rrweb.emit({
			...meta(),
			data: {
				href: "https://example.com/?gclid=secret123&other=value#section",
				width: 1,
				height: 1,
			},
		} as never);
		recorder["_flushBuffer"]();
		expect(shipped().find((event) => event.type === 4)?.data.href).toBe(
			"https://example.com/?gclid=<masked>&other=value",
		);
	});

	it("uses maskCapturedNetworkRequestFn to mask page URLs when configured", () => {
		const maskFn = vi.fn((data: { name: string }) => ({
			...data,
			name: data.name.replace(/token=[^&]+/, "token=[REDACTED]"),
		}));
		const { rrweb, recorder, shipped } = setup({ maskCapturedNetworkRequestFn: maskFn as never });
		rrweb.emit({
			...meta(),
			data: { href: "https://example.com/?token=secret123&other=value", width: 1, height: 1 },
		} as never);
		recorder["_flushBuffer"]();
		expect(maskFn).toHaveBeenCalledWith(
			expect.objectContaining({ name: "https://example.com/?token=secret123&other=value" }),
		);
		expect(shipped().find((event) => event.type === 4)?.data.href).toBe(
			"https://example.com/?token=[REDACTED]&other=value",
		);
	});

	it("supports a maskCapturedNetworkRequestFn that returns url instead of name", () => {
		const { rrweb, recorder, shipped } = setup({
			maskCapturedNetworkRequestFn: ((data: { name: string }) => ({
				url: data.name.replace(/token=[^&]+/, "token=[REDACTED]"),
			})) as never,
		});
		rrweb.emit({
			...meta(),
			data: { href: "https://example.com/?token=secret123", width: 1, height: 1 },
		} as never);
		recorder["_flushBuffer"]();
		expect(shipped().find((event) => event.type === 4)?.data.href).toBe(
			"https://example.com/?token=[REDACTED]",
		);
	});

	it("masks the page views a recording marks", () => {
		const { fake, buffered } = setup({ maskPersonalDataProperties: true });
		fake.capturedEvent("$pageview", { $current_url: "https://example.com/?fbclid=abc" });
		expect(
			buffered().find((event) => event.type === 5 && event.data.tag === "$pageview")?.data.payload,
		).toEqual({ href: "https://example.com/?fbclid=<masked>" });
	});
});

describe("$snapshot_host stamping", () => {
	const stamped = (options: SessionReplayOptions = {}) => {
		const { rrweb, recorder, fake } = setup(options);
		rrweb.emit(incremental(1));
		recorder["_flushBuffer"]();
		return fake.sent[0]?.events[0]?.properties;
	};

	it("stamps the current hostname on every flushed $snapshot", () => {
		expect(stamped()?.$snapshot_host).toBe(window.location.hostname);
	});

	it("stamps the host of the masked URL when a masking function rewrites it", () => {
		expect(
			stamped({
				maskCapturedNetworkRequestFn: (data) => ({ ...data, name: "https://masked.example.net/" }),
			})?.$snapshot_host,
		).toBe("masked.example.net");
	});

	it("omits the property when masking removes the URL", () => {
		expect(stamped({ maskCapturedNetworkRequestFn: () => null })).not.toHaveProperty(
			"$snapshot_host",
		);
	});

	it("omits the property when the masked URL does not parse", () => {
		expect(
			stamped({ maskCapturedNetworkRequestFn: (data) => ({ ...data, name: "not a url" }) }),
		).not.toHaveProperty("$snapshot_host");
	});
});
