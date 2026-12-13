import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { proxySecretSet } from "./env.ts";
import { firstPartyPathOf, plovent } from "./plugin.ts";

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

describe("the site's server's configuration", () => {
	/** `virtual:plovent/server` as a build's server environment loads it. */
	const serverConfigOf = async (
		server?: NonNullable<Parameters<typeof plovent>[0]>["server"],
	): Promise<Record<string, unknown> | null> => {
		const plugin = plovent({
			projectToken: "phc_build",
			release: { name: "s", version: "1" },
			...(server === undefined ? {} : { server }),
		});
		const root = mkdtempSync(join(tmpdir(), "plovent-build-"));
		(plugin.config as (config: object, env: object) => unknown)(
			{ root },
			{ command: "build", mode: "production" },
		);
		const load = plugin.load as (this: object, id: string) => string | Promise<string> | null;
		const code = await load.call(
			{ environment: { name: "ssr", config: { consumer: "server" } } },
			"\0virtual:plovent/server",
		);
		return JSON.parse(/^export default (.*);$/mu.exec(code ?? "")?.[1] ?? "null") as Record<
			string,
			unknown
		> | null;
	};

	it("carries an id of its own each build, so a deploy's kept pages are never the last one's", async () => {
		const one = await serverConfigOf();
		const two = await serverConfigOf();
		expect(one?.release).toEqual(two?.release);
		expect(one?.buildId).toMatch(/^[0-9a-f-]{36}$/u);
		expect(two?.buildId).not.toBe(one?.buildId);
	});

	it("carries where the site follows campaign links, where it says, and nothing of them where it does not", async () => {
		expect(await serverConfigOf()).not.toHaveProperty("links");
		expect((await serverConfigOf({ links: true }))?.links).toBe(true);
		expect((await serverConfigOf({ links: { path: "/r", former: ["/go"] } }))?.links).toEqual({
			path: "/r",
			former: ["/go"],
		});
	});

	it("carries pages served and search crawls turned off where the site says, and neither where it does not", async () => {
		const unset = await serverConfigOf();
		expect(unset).not.toHaveProperty("servedPages");
		expect(unset).not.toHaveProperty("crawls");
		expect(await serverConfigOf({ crawls: false })).toMatchObject({ crawls: false });
		expect(await serverConfigOf({ crawls: false })).not.toHaveProperty("servedPages");
		expect(await serverConfigOf({ servedPages: false, crawls: true })).toMatchObject({
			servedPages: false,
			crawls: true,
		});
	});
});
