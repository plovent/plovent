/**
 * Whether `/flags` was asked by a client or a server: what the request says,
 * then its User-Agent, a PostHog SDK's or Plovent's own, then a browser's headers.
 */

import { describe, expect, it } from "vitest";
import { runtimeOf } from "./runtime.ts";

const agent = (ua: string) => new Headers({ "user-agent": ua });

describe("runtimeOf", () => {
	it("takes what the request says first", () => {
		expect(runtimeOf("server", agent("posthog-react-native/5.4.2"))).toBe("server");
		expect(runtimeOf("CLIENT", new Headers())).toBe("client");
		expect(runtimeOf("anything", new Headers())).toBe("all");
	});

	it("reads an SDK's User-Agent, PostHog's or Plovent's", () => {
		expect(runtimeOf(undefined, agent("posthog-react-native/5.4.2"))).toBe("client");
		expect(runtimeOf(undefined, agent("plovent-react-native/0.1.0"))).toBe("client");
		expect(runtimeOf(undefined, agent("posthog-node/5.1.0"))).toBe("server");
		expect(runtimeOf(undefined, agent("posthog-ruby3.1.0"))).toBe("server");
		expect(runtimeOf(undefined, agent("plovent-ruby3.1.0"))).toBeNull();
		expect(runtimeOf(undefined, agent("plovent-unknown/1.0.0"))).toBeNull();
	});

	it("takes a browser by its user agent or headers, and leaves the rest unknown", () => {
		expect(runtimeOf(undefined, agent("Mozilla/5.0 (iPhone)"))).toBe("client");
		expect(runtimeOf(undefined, new Headers({ origin: "https://example.com" }))).toBe("client");
		expect(runtimeOf(undefined, agent("curl/8.7.1"))).toBe("server");
		expect(runtimeOf(undefined, agent("okhttp/4.12.0"))).toBeNull();
	});
});
