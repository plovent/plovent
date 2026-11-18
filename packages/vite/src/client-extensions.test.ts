/**
 * What the page's client installs by default, as the plugin decides it from the
 * site: tracing headers only where the site has a server of its own to read
 * them; and the site's exposure destinations, only where it names them.
 */

import type { Plugin } from "vite";
import { describe, expect, it } from "vitest";
import { CLIENT_ID, exposuresModule } from "./client-module.ts";
import { plovent } from "./plugin.ts";

type Hook = (...args: unknown[]) => unknown;
const call = (plugin: Plugin, name: keyof Plugin, self: object, ...args: unknown[]): unknown => {
	const hook = plugin[name] as Hook | { handler: Hook } | undefined;
	const fn = typeof hook === "function" ? hook : hook?.handler;
	return fn?.apply(self, args);
};

/** The browser's client module, as a production build of the site loads it. */
function clientModule(options: Parameters<typeof plovent>[0] = {}): string {
	const plugin = plovent({
		host: "https://plovent.example.com",
		projectToken: "phc_x",
		...options,
	});
	call(plugin, "config", {}, { root: process.cwd() }, { command: "build", mode: "production" });
	const browser = { environment: { name: "client", config: { consumer: "client" } } };
	return String(call(plugin, "load", browser, `\0${CLIENT_ID}`));
}

describe("the extensions the page's client installs by default", () => {
	it("include tracing headers where the site has a server of its own to read them", () => {
		expect(clientModule()).toContain("@plovent/browser/tracing");
	});

	it("leave them out of a site with none, where nothing reads them, unless it asks", () => {
		const page = clientModule({ server: false });
		expect(page).not.toContain("@plovent/browser/tracing");
		expect(page).toContain("@plovent/browser/errors");
		expect(clientModule({ server: false, capture: { tracing: true } })).toContain(
			"@plovent/browser/tracing",
		);
	});
});

describe("the site's exposure destinations", () => {
	it("are none unless the site names its module", () => {
		expect(clientModule()).not.toContain("@plovent/browser/exposures");
	});

	it("are imported at the visitor's first exposure, from the module the site names", () => {
		const page = clientModule({ capture: { exposures: "/src/exposures.ts" } });
		expect(page).toContain(`import { exposures } from "@plovent/browser/exposures";`);
		expect(page).toContain(`exposures({ load: () => import("/src/exposures.ts") })`);
		// Never imported up front: the module is the destinations' chunk, loaded once one is heard.
		expect(page).not.toMatch(/^import .* from "\/src\/exposures\.ts"/mu);
	});

	it("name a module relative to the root by its path, a package's as given", () => {
		const root = new URL("..", import.meta.url).pathname.replace(/\/$/u, "");
		expect(exposuresModule("./src/exposures.ts", root)).toBe(`${root}/src/exposures.ts`);
		expect(exposuresModule("/src/exposures.ts", root)).toBe("/src/exposures.ts");
		expect(exposuresModule("src/client-module.ts", root)).toBe(`${root}/src/client-module.ts`);
		expect(exposuresModule("@acme/exposures", root)).toBe("@acme/exposures");
	});
});
