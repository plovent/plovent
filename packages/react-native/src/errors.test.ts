/**
 * An app's errors as `$exception` events, on a stand-in device: what nothing
 * caught, rejected promises, fatal errors written before the app ends, what
 * the app sends itself, and Hermes frames with their chunk id.
 */

import { afterEach, describe, expect, it } from "vitest";
import { createPloventWith, type PloventOptions } from "./client.ts";
import {
	type CapturedEvent,
	fakeDeployment,
	fakeErrorUtils,
	fakeFileSystem,
	fakeHermes,
	fakeHost,
} from "./tests/device.ts";

const OPTIONS = {
	projectToken: "phc_test",
	apiHost: "https://plovent.example.com",
	captureAppLifecycleEvents: false,
	flags: false,
} satisfies PloventOptions;

type Exception = {
	type: string;
	value: string;
	mechanism: { type: string; handled: boolean };
	stacktrace?: { frames: Array<Record<string, unknown>> };
};

const exceptionsOf = (events: CapturedEvent[]) =>
	events
		.filter((event) => event.event === "$exception")
		.map((event) => ({
			...event,
			list: event.properties.$exception_list as Exception[],
		}));

const scope = globalThis as { HermesInternal?: unknown; _ploventChunkIds?: unknown };
afterEach(() => {
	delete scope.HermesInternal;
	delete scope._ploventChunkIds;
});

describe("errors", () => {
	it("captures what nothing caught as the project says, and passes every error on", async () => {
		const deployment = fakeDeployment();
		const errorUtils = fakeErrorUtils();
		const reactNatives = errorUtils.getGlobalHandler();
		const quiet = createPloventWith(OPTIONS, fakeHost({ fetch: deployment.fetch, errorUtils }));
		await quiet.ready();
		await quiet.flush();
		expect(errorUtils.getGlobalHandler()).toBe(reactNatives);
		errorUtils.throw(new TypeError("not captured"), false);
		expect(errorUtils.ended).toHaveLength(1);
		await quiet.shutdown(50);

		// The project's "autocapture exceptions", from its config.
		deployment.state.config = { autocaptureExceptions: true };
		const client = createPloventWith(OPTIONS, fakeHost({ fetch: deployment.fetch, errorUtils }));
		await client.ready();
		await expect.poll(() => errorUtils.getGlobalHandler()).not.toBe(reactNatives);
		await client.flush();
		errorUtils.throw(new TypeError("Cannot read property 'id' of undefined"), false);
		expect(errorUtils.ended).toHaveLength(2);
		await client.flush();
		const [exception] = exceptionsOf(deployment.events);
		expect(exception?.list[0]).toMatchObject({
			type: "TypeError",
			value: "Cannot read property 'id' of undefined",
			mechanism: { type: "onuncaughtexception", handled: false },
		});
		expect(exception?.properties.$exception_level).toBe("error");
		expect(exceptionsOf(deployment.events)).toHaveLength(1);
		await client.shutdown(50);
	});

	it("writes a fatal error to the device before the app ends, and sends it at the next launch", async () => {
		const deployment = fakeDeployment();
		const fileSystem = fakeFileSystem();
		const errorUtils = fakeErrorUtils();
		let savedWhenEnded = false;
		errorUtils.setGlobalHandler(() => {
			savedWhenEnded = [...fileSystem.files.values()].some((file) => file.includes("$exception"));
		});
		const host = fakeHost({ fetch: deployment.fetch, errorUtils, modules: { fileSystem } });
		const first = createPloventWith({ ...OPTIONS, errors: { capture: true } }, host);
		await first.ready();
		await first.flush();
		deployment.state.online = false;
		errorUtils.throw(new Error("Render failed"), true);
		await expect.poll(() => savedWhenEnded).toBe(true);

		// The app ended: the next launch sends it.
		deployment.state.online = true;
		const second = createPloventWith(
			{ ...OPTIONS, errors: { capture: true } },
			fakeHost({
				fetch: deployment.fetch,
				errorUtils: fakeErrorUtils(),
				modules: { fileSystem },
			}),
		);
		await second.ready();
		await second.flush();
		const [fatal] = exceptionsOf(deployment.events);
		expect(fatal?.properties.$exception_level).toBe("fatal");
		expect(fatal?.list[0]).toMatchObject({ type: "Error", value: "Render failed" });
		await second.shutdown(50);
	});

	it("captures promises rejected with no handler, on Hermes", async () => {
		const deployment = fakeDeployment();
		const hermes = fakeHermes();
		const client = createPloventWith(
			{ ...OPTIONS, errors: { capture: { uncaughtExceptions: false } } },
			fakeHost({ fetch: deployment.fetch, hermes, errorUtils: fakeErrorUtils() }),
		);
		await client.ready();
		expect(hermes.tracking).toBe(true);
		hermes.reject(new RangeError("Invalid time value"));
		await client.flush();
		const [exception] = exceptionsOf(deployment.events);
		expect(exception?.list[0]).toMatchObject({
			type: "RangeError",
			mechanism: { type: "onunhandledrejection", handled: false },
		});
		await client.shutdown(50);
	});

	it("sends what the app caught, with its time, and leaves out what a rule suppresses", async () => {
		const deployment = fakeDeployment();
		deployment.state.config = {
			errorTracking: {
				suppressionRules: [
					{
						type: "OR",
						values: [{ key: "$exception_values", operator: "icontains", value: "network" }],
					},
				],
			},
		};
		const client = createPloventWith(OPTIONS, fakeHost({ fetch: deployment.fetch }));
		const before = new Date();
		client.captureException(new Error("Payment declined"), { order: 42 });
		await client.ready();
		await client.flush();
		client.captureException(new Error("Network request failed"));
		client.captureException("A message, not an error");
		await client.flush();
		const exceptions = exceptionsOf(deployment.events);
		expect(exceptions.map((exception) => exception.list[0]?.value)).toEqual([
			"Payment declined",
			"A message, not an error",
		]);
		expect(exceptions[0]?.properties.order).toBe(42);
		expect(exceptions[0]?.list[0]?.mechanism.handled).toBe(true);
		expect(new Date(exceptions[0]?.timestamp ?? 0).getTime()).toBeGreaterThanOrEqual(
			before.getTime(),
		);
		await client.shutdown(50);
	});

	it("says a Hermes frame is Hermes's, with the chunk id its bundle recorded", async () => {
		scope.HermesInternal = {};
		scope._ploventChunkIds = {
			"Error\n    at global (address at index.android.bundle:1:96)": "0f6c4c2e-chunk",
		};
		const deployment = fakeDeployment();
		const client = createPloventWith(OPTIONS, fakeHost({ fetch: deployment.fetch }));
		await client.ready();
		const error = new Error("Cart is empty");
		error.stack = [
			"Error: Cart is empty",
			"    at checkout (address at index.android.bundle:1:184467)",
			"    at onPress (address at index.android.bundle:1:9921)",
		].join("\n");
		client.captureException(error);
		await client.flush();
		const frames = exceptionsOf(deployment.events)[0]?.list[0]?.stacktrace?.frames ?? [];
		expect(
			frames.map((frame) => [frame.function, frame.colno, frame.platform, frame.chunk_id]),
		).toEqual([
			["onPress", 9921, "hermes", "0f6c4c2e-chunk"],
			["checkout", 184467, "hermes", "0f6c4c2e-chunk"],
		]);
		await client.shutdown(50);
	});

	it("captures nothing when told not to", async () => {
		const deployment = fakeDeployment();
		deployment.state.config = { autocaptureExceptions: true };
		const errorUtils = fakeErrorUtils();
		const hermes = fakeHermes();
		const client = createPloventWith(
			{ ...OPTIONS, errors: false },
			fakeHost({ fetch: deployment.fetch, errorUtils, hermes }),
		);
		await client.ready();
		await client.flush();
		errorUtils.throw(new Error("not captured"), false);
		client.captureException(new Error("not captured either"));
		await client.flush();
		expect(hermes.tracking).toBe(false);
		expect(exceptionsOf(deployment.events)).toEqual([]);
		await client.shutdown(50);
	});
});
