import { describe, expect, it } from "vitest";
import { redactWebhookUrl } from "./webhook-url.ts";

describe("redactWebhookUrl", () => {
	it("keeps host and port, so two webhooks can be told apart, and never the secret", () => {
		const redacted = redactWebhookUrl(
			"https://user:password@example.com:8443/hooks/credential?token=secret",
		);
		expect(redacted).toBe("https://example.com:8443");
		expect(redacted).not.toContain("password");
		expect(redacted).not.toContain("token=secret");
	});

	it.each([
		["https://Example.COM/hook?x=1", "https://example.com"],
		["HTTPS://example.com", "https://example.com"],
		// A default port is kept, as `urlsplit` keeps it and WHATWG's URL does not.
		["https://example.com:443/x", "https://example.com:443"],
		["https://example.com:/x", "https://example.com"],
		["http://[::1]:8080/x", "http://::1:8080"],
		["https://[fe80::1%25eth0]/x", "https://fe80::1%25eth0"],
		["https://[v1.fe]/x", "https://v1.fe"],
		["  https://example.com/\tx", "https://example.com"],
		["https://exämple.com/x", "https://exämple.com"],
		["https://example.com:99999/x", "<redacted>"],
		["https://example.com:abc/x", "<redacted>"],
		["https://[::1]:80:90/y", "<redacted>"],
		["https://[1.2.3.4]/x", "<redacted>"],
		["https://a]b/x", "<redacted>"],
		["https://x[::1]/y", "<redacted>"],
		["https://[::1]x/y", "<redacted>"],
		["https://[broken/path", "<redacted>"],
		["not-a-url", "<redacted>"],
		["mailto:someone@example.com", "<redacted>"],
		["//example.com/x", "<redacted>"],
	])("reads %s as CPython's urlsplit does", (url, redacted) => {
		expect(redactWebhookUrl(url)).toBe(redacted);
	});
});
