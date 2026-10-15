/**
 * What the plugin's own modules import, it resolves from where the plugin is
 * installed: a site that installed only the plugin, or only `@plovent/astro`,
 * cannot resolve `@plovent/worker` itself, and a bundle would leave its import
 * as one the deployed Worker cannot load, so a server's binding would go
 * unused and its fetch blocked (error 1042).
 */

import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { plovent } from "./plugin.ts";

const PRIVACY = "\0virtual:plovent/privacy";
const SELF = fileURLToPath(new URL("./plugin.ts", import.meta.url).href);

function resolving(id: string, importer: string | undefined) {
	const plugin = plovent({ host: "https://plovent.example.com", projectToken: "phc_test" });
	const asked: { id: string; importer: string | undefined }[] = [];
	const context = {
		resolve: async (what: string, from: string | undefined) => {
			asked.push({ id: what, importer: from });
			return { id: `/resolved/${what}` };
		},
	};
	const hook = plugin.resolveId as unknown as (
		this: typeof context,
		id: string,
		importer: string | undefined,
	) => unknown;
	return { result: hook.call(context, id, importer), asked };
}

describe("the plugin's own modules' imports", () => {
	it("resolves @plovent/worker from the plugin, for the privacy module's binding", async () => {
		const { result, asked } = resolving("@plovent/worker", PRIVACY);
		expect(await result).toEqual({ id: "/resolved/@plovent/worker" });
		expect(asked).toEqual([{ id: "@plovent/worker", importer: SELF }]);
	});

	it("resolves the browser library from the plugin too", async () => {
		const { asked } = resolving("@plovent/browser/privacy", PRIVACY);
		expect(asked).toEqual([{ id: "@plovent/browser/privacy", importer: SELF }]);
	});

	it("leaves the app's own imports of them to the app", () => {
		expect(resolving("@plovent/worker", "/site/src/server.ts").result).toBeNull();
	});
});
