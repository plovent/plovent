/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/tests/client-conformance.spec.ts.
 */

import type { Client, RemoteConfig, RemoteConfigResult } from "../src/common/index.ts";
import { runClientConformanceSuite } from "./common/client-conformance.ts";
import { createFetch, type SentRequest } from "./helpers.ts";
import { createPostHog, type Extension } from "./support/core.ts";

runClientConformanceSuite("browser-next", async () => {
	const requests: SentRequest[] = [];
	let client: Client | undefined;
	let publishRemoteConfig: ((result: RemoteConfigResult) => void) | undefined;
	const extension: Extension = {
		name: "conformance",
		setup(value) {
			client = value;
		},
		dispose() {},
	};
	const posthog = await createPostHog({
		projectToken: "ph_test",
		storage: false,
		navigator: false,
		fetch: createFetch(requests),
		initialPersonProperties: { initial: true },
		extensions: [extension],
		remoteConfigLoader: () =>
			new Promise<RemoteConfig | undefined>((resolve) => {
				publishRemoteConfig = (result) => resolve(result.ok ? result.config : undefined);
			}),
	});
	if (!client) {
		throw new Error("The conformance extension did not receive a client");
	}

	return {
		client,
		async publishRemoteConfig(result) {
			const config = posthog.getRemoteConfig();
			await Promise.resolve();
			publishRemoteConfig?.(result);
			await config;
		},
		dispose: () => posthog.dispose(),
	};
});
