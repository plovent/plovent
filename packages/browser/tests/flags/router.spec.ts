/*
 * A router's visit tagged by an ad that landed off its pages (API.md §5.62):
 * its flag's record says `url_expanded`, and the client says so once, as
 * its flag call, whichever answer brought it (the page's bootstrap or
 * `/flags`), for the router's match report; no page reads that flag, as its
 * slot is not on the page. Any other record is reported only when read.
 */

import type { FlagValue } from "../../src/flags/types.ts";
import type { TestClient } from "../support/test-client.ts";
import {
	answer,
	createConfig,
	createFlagsClient,
	disposeFlags,
	record,
	setupFlags,
} from "./helpers.ts";

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	disposeFlags();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const flagCalls = (client: TestClient) =>
	(client.capture as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
		([event]) => event === "$feature_flag_called",
	);

const expanded = record("router-hero", null as unknown as FlagValue, {
	reason: {
		code: "url_expanded",
		condition_index: null,
		description: "Tagged by an ad, landed off the router's pages",
	},
});

describe("a router's tagged visit landed off its pages", () => {
	it("is said once, as the router's flag call, with its reason, and nothing else is", () => {
		const client = createFlagsClient({ distinctId: "visitor-1" });
		const flags = setupFlags(
			client,
			createConfig({
				bootstrap: {
					distinctId: "visitor-1",
					response: answer(
						{ other: true },
						{
							flags: {
								other: record("other", true),
								"router-hero": expanded,
							},
						},
					),
				},
			}),
		);
		const calls = flagCalls(client);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.[1]).toMatchObject({
			$feature_flag: "router-hero",
			$feature_flag_reason_code: "url_expanded",
		});
		// The same answer again says nothing more: once a visitor, flag and day.
		flags.receivedFeatureFlags({
			flags: { "router-hero": expanded },
			errorsWhileComputingFlags: false,
		});
		expect(flagCalls(client)).toHaveLength(1);
	});
});
