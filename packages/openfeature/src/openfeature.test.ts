import { FlagshipServerProvider } from "@cloudflare/flagship/server";
import { OpenFeature, type Hook as ServerHook } from "@openfeature/server-sdk";
import type { Hook as WebHook } from "@openfeature/web-sdk";
import { readV1Batch, readV1Context } from "@plovent/wire-posthog";
import { describe, expect, it } from "vitest";
import manifest from "../package.json" with { type: "json" };
import { CAPTURE_PATH, CaptureClient, CaptureError, SDK_VERSION } from "./capture.ts";
import { type Evaluation, exposureHook, exposureOf } from "./exposure.ts";
import { BINDING_PROVIDER, withExposures } from "./flagship.ts";

const HOST = "https://analytics.example.com";
const TOKEN = "phc_openfeature_test";

/** A `fetch` that answers each request in turn, `ok` once they run out, and keeps them. */
function recording(...answers: Array<() => Response>) {
	const requests: Request[] = [];
	const fetch = async (request: Request) => {
		requests.push(request.clone());
		const answer = answers.shift();
		return answer ? answer() : Response.json({ results: {} });
	};
	return { requests, fetch };
}

/** The events a recorded request carries, read by Plovent's own Capture V1 decoder. */
async function decoded(request: Request) {
	const batch = await readV1Batch(request.clone(), readV1Context(request.headers));
	return batch.events.map((event) => event.wire);
}

type Answer = { value: unknown; variant?: string; reason: string };

/** A Flagship binding that answers each flag as given, and the default for any other. */
function binding(flags: Record<string, Answer>): Flagship {
	const details = async <T>(flagKey: string, defaultValue: T) => {
		const answer = flags[flagKey];
		return answer
			? { flagKey, value: answer.value as T, variant: answer.variant, reason: answer.reason }
			: { flagKey, value: defaultValue, reason: "ERROR", errorCode: "FLAG_NOT_FOUND" };
	};
	return {
		// oxlint-disable-next-line typescript/no-deprecated -- the binding's deprecated call, stood in for as the others are
		get: async (flagKey, defaultValue) => flags[flagKey]?.value ?? defaultValue,
		getDetails: details as Flagship["getDetails"],
		getValue: (async (flagKey: string, defaultValue: unknown) =>
			(await details(flagKey, defaultValue)).value) as Flagship["getValue"],
		getBooleanDetails: details,
		getStringDetails: details,
		getNumberDetails: details,
		getObjectDetails: details,
		getBooleanValue: async (flagKey, defaultValue) => (await details(flagKey, defaultValue)).value,
		getStringValue: async (flagKey, defaultValue) => (await details(flagKey, defaultValue)).value,
		getNumberValue: async (flagKey, defaultValue) => (await details(flagKey, defaultValue)).value,
		getObjectValue: async (flagKey, defaultValue) => (await details(flagKey, defaultValue)).value,
	};
}

const split = (flag: string, variant: string, more: Partial<Evaluation> = {}): Evaluation => ({
	flag,
	value: variant,
	variant,
	reason: "SPLIT",
	context: { targetingKey: "user-42" },
	...more,
});

describe("exposureOf", () => {
	it("makes a split's evaluation the `$feature_flag_called` experiments count", () => {
		expect(
			exposureOf(split("checkout", "treatment", { provider: "Flagship Server Provider" })),
		).toEqual({
			event: "$feature_flag_called",
			distinct_id: "user-42",
			properties: {
				$feature_flag: "checkout",
				$feature_flag_response: "treatment",
				"$feature/checkout": "treatment",
				$feature_flag_reason: "experiment_split",
				$feature_flag_reason_code: "experiment_split",
				$feature_flag_openfeature_reason: "SPLIT",
				$feature_flag_variant: "treatment",
				$feature_flag_provider: "Flagship Server Provider",
				$geoip_disable: true,
			},
		});
	});

	it("exposes no one where no split chose the variant", () => {
		for (const reason of ["DEFAULT", "DISABLED", "ERROR", "TARGETING_MATCH", "CACHED", undefined]) {
			expect(exposureOf(split("checkout", "treatment", { reason }))).toBeNull();
		}
		expect(
			exposureOf(split("checkout", "treatment", { reason: "TARGETING_MATCH" }), {
				reasons: ["SPLIT", "TARGETING_MATCH"],
			}),
		).not.toBeNull();
	});

	it("needs someone to have been exposed, and a variant to name", () => {
		expect(exposureOf(split("checkout", "treatment", { context: {} }))).toBeNull();
		expect(
			exposureOf(split("checkout", "treatment", { context: { userId: 7 } }))?.distinct_id,
		).toBe("7");
		// A number's or an object's value is no variant's name.
		expect(exposureOf({ ...split("limits", "x"), variant: undefined, value: 10 })).toBeNull();
		expect(
			exposureOf({ ...split("dark-mode", "x"), variant: undefined, value: true })?.properties
				.$feature_flag_response,
		).toBe("true");
	});

	it("keeps to the flags and the person it is told", () => {
		expect(exposureOf(split("checkout", "treatment"), { flags: ["pricing"] })).toBeNull();
		const got = exposureOf(split("checkout", "treatment", { context: { account: "acme" } }), {
			distinctId: (context) => String(context.account),
			properties: () => ({ $groups: { company: "acme" } }),
		});
		expect(got?.distinct_id).toBe("acme");
		expect(got?.properties.$groups).toEqual({ company: "acme" });
	});
});

describe("CaptureClient", () => {
	it("sends what Plovent's own Capture V1 decoder takes", async () => {
		const { requests, fetch } = recording();
		const client = new CaptureClient({ host: `${HOST}/`, token: TOKEN, fetch });
		client.capture({ event: "signup", distinct_id: "user-42", properties: { plan: "pro" } });
		client.capture({ event: "upgrade", distinct_id: "user-42", properties: {} });
		await client.flush();
		expect(requests).toHaveLength(1);
		const [request] = requests as [Request];
		expect(request.url).toBe(`${HOST}${CAPTURE_PATH}`);
		const events = await decoded(request);
		expect(events.map((event) => [event?.event, event?.distinct_id])).toEqual([
			["signup", "user-42"],
			["upgrade", "user-42"],
		]);
		expect(events[0]?.properties).toMatchObject({ plan: "pro", $lib: "plovent-openfeature" });
	});

	it("names itself to Plovent by the package's own version", async () => {
		const { requests, fetch } = recording();
		const client = new CaptureClient({ host: HOST, token: TOKEN, fetch });
		client.capture({ event: "signup", distinct_id: "user-42", properties: {} });
		await client.flush();
		expect(SDK_VERSION).toBe(manifest.version);
		expect(requests[0]?.headers.get("PostHog-Sdk-Info")).toBe(
			`plovent-openfeature/${manifest.version}`,
		);
		const [event] = await decoded(requests[0] as Request);
		expect(event?.properties).toMatchObject({ $lib_version: manifest.version });
	});

	it("hands a Worker its send to wait for", async () => {
		const { requests, fetch } = recording();
		const waited: Array<Promise<unknown>> = [];
		const client = new CaptureClient({
			host: HOST,
			token: TOKEN,
			fetch,
			waitUntil: (promise) => waited.push(promise),
		});
		client.capture({ event: "a", distinct_id: "user-1", properties: {} });
		client.capture({ event: "b", distinct_id: "user-1", properties: {} });
		expect(waited).toHaveLength(1);
		await Promise.all(waited);
		expect(requests).toHaveLength(1);
	});

	it("retries what Plovent asks to have back, and stops at a refusal", async () => {
		const kept = crypto.randomUUID();
		const { requests, fetch } = recording(
			() => new Response("busy", { status: 503 }),
			() => Response.json({ results: { [kept]: { result: "retry" } } }),
			() => new Response("bad token", { status: 401 }),
		);
		const errors: unknown[] = [];
		const client = new CaptureClient({
			host: HOST,
			token: TOKEN,
			fetch,
			delayMs: 0,
			onError: (error) => errors.push(error),
		});
		client.capture({ event: "a", distinct_id: "user-1", properties: {}, uuid: kept });
		client.capture({ event: "b", distinct_id: "user-1", properties: {} });
		await client.flush();
		expect(requests.map((request) => request.headers.get("PostHog-Attempt"))).toEqual([
			"1",
			"2",
			"3",
		]);
		// The third carried only the event Plovent asked to have back.
		const third = await decoded(requests[2] as Request);
		expect(third.map((event) => event?.uuid)).toEqual([kept]);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toBeInstanceOf(CaptureError);
	});
});

describe("exposureHook", () => {
	it("is a hook to both OpenFeature SDKs", () => {
		const hook = exposureHook({ host: HOST, token: TOKEN });
		const server: ServerHook = hook;
		const web: WebHook = hook;
		expect(server).toBe(web);
	});

	it("sends Flagship's splits, once a person, through OpenFeature", async () => {
		const { requests, fetch } = recording();
		const hook = exposureHook({ host: HOST, token: TOKEN, fetch });
		await OpenFeature.setProviderAndWait(
			new FlagshipServerProvider({
				binding: binding({
					checkout: { value: "treatment", variant: "treatment", reason: "SPLIT" },
					banner: { value: true, variant: "on", reason: "TARGETING_MATCH" },
				}),
			}),
		);
		OpenFeature.addHooks(hook);
		try {
			const client = OpenFeature.getClient();
			for (const user of ["user-1", "user-1", "user-2"]) {
				expect(await client.getStringValue("checkout", "control", { targetingKey: user })).toBe(
					"treatment",
				);
				await client.getBooleanValue("banner", false, { targetingKey: user });
			}
			await hook.flush();
		} finally {
			OpenFeature.clearHooks();
			await OpenFeature.clearProviders();
		}
		const events = (await Promise.all(requests.map(decoded))).flat();
		expect(events.map((event) => [event?.distinct_id, event?.properties?.$feature_flag])).toEqual([
			["user-1", "checkout"],
			["user-2", "checkout"],
		]);
		expect(events[0]?.properties).toMatchObject({
			$feature_flag_response: "treatment",
			$feature_flag_provider: "Flagship Server Provider",
		});
	});
});

describe("withExposures", () => {
	it("takes the Workers runtime's own binding and gives back what it was given, a newer binding's other members with it", async () => {
		const { fetch } = recording();
		const client = new CaptureClient({ host: HOST, token: TOKEN, fetch });
		// `env.FLAGS`, as `@cloudflare/workers-types` types it: taken, and what comes back is one.
		const given: Flagship = binding({ theme: { value: "dark", variant: "dark", reason: "SPLIT" } });
		const flags: Flagship = withExposures(given, { client });
		expect(await flags.getStringValue("theme", "light", { targetingKey: "user-1" })).toBe("dark");
		expect(Object.keys(flags).sort()).toEqual(Object.keys(given).sort());

		// A binding with more than this package wraps: the rest answers as the binding's own does,
		// asked of the binding itself, which a method that keeps private state needs.
		class Newer {
			#asked = 0;
			readonly region = "weur";
			evaluations(): number {
				return ++this.#asked;
			}
		}
		const newer = Object.assign(new Newer(), given);
		const wrapped = withExposures(newer, { client });
		expect(wrapped.evaluations()).toBe(1);
		expect(wrapped.evaluations()).toBe(2);
		expect(wrapped.region).toBe("weur");
		expect(await wrapped.getStringValue("theme", "light", { targetingKey: "user-2" })).toBe("dark");
	});

	it("records the binding's splits and answers as the binding does", async () => {
		const { requests, fetch } = recording();
		const client = new CaptureClient({ host: HOST, token: TOKEN, fetch });
		const flags = withExposures(
			binding({
				pricing: { value: 49, variant: "high", reason: "SPLIT" },
				theme: { value: "dark", variant: "dark", reason: "DEFAULT" },
				banner: { value: true, variant: "on", reason: "SPLIT" },
			}),
			{ client },
		);
		const user = { targetingKey: "user-9" };
		expect(await flags.getNumberValue("pricing", 29, user)).toBe(49);
		expect((await flags.getNumberDetails("pricing", 29, user)).variant).toBe("high");
		expect(await flags.getStringValue("theme", "light", user)).toBe("dark");
		expect(await flags.getStringValue("missing", "light", user)).toBe("light");
		// oxlint-disable-next-line typescript/no-deprecated -- that the deprecated call still answers is what this checks
		expect(await flags.get("pricing", 29, user)).toBe(49);
		// The binding's own `getValue`, which infers the type from the default, recorded too.
		expect(await flags.getValue("banner", false, user)).toBe(true);
		expect((await flags.getDetails("banner", false, user)).variant).toBe("on");
		await client.flush();
		const events = (await Promise.all(requests.map(decoded))).flat();
		expect(events.map((event) => event?.properties?.$feature_flag)).toEqual(["pricing", "banner"]);
		expect(events[0]?.properties).toMatchObject({
			$feature_flag: "pricing",
			$feature_flag_response: "high",
			$feature_flag_provider: BINDING_PROVIDER,
		});
	});
});
