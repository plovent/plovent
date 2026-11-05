import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { proxySecretSet } from "./env.ts";
import { firstPartyPathOf } from "./plugin.ts";

describe("where the site serves capture", () => {
	it("is /_p where the deployment is bound, the path given, or nowhere", () => {
		expect(firstPartyPathOf({ binding: "PLOVENT" })).toBe("/_p");
		expect(firstPartyPathOf({ binding: "PLOVENT", firstParty: { path: "stats" } })).toBe("/stats");
		expect(firstPartyPathOf({ binding: "PLOVENT", firstParty: false })).toBeUndefined();
		expect(firstPartyPathOf({})).toBeUndefined();
		expect(firstPartyPathOf(undefined)).toBeUndefined();
	});

	it("is /_p without a binding where asked, for a Worker with a proxy secret", () => {
		expect(firstPartyPathOf({ firstParty: true })).toBe("/_p");
		expect(firstPartyPathOf({ firstParty: { path: "/stats" } })).toBe("/stats");
		expect(firstPartyPathOf({ firstParty: false })).toBeUndefined();
	});
});

describe("whether development has the proxy secret", () => {
	it("reads the environment, then .dev.vars, and nothing of the secret but that it is set", () => {
		const dir = mkdtempSync(join(tmpdir(), "plovent-proxy-"));
		expect(proxySecretSet(dir, {})).toBe(false);
		expect(proxySecretSet(dir, { PLOVENT_PROXY_SECRET: "prx_x" })).toBe(true);
		writeFileSync(join(dir, ".dev.vars"), 'PLOVENT_PROXY_SECRET="prx_y"\n');
		expect(proxySecretSet(dir, {})).toBe(true);
	});
});
