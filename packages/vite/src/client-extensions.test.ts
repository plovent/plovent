/**
 * What the page's client installs by default, as the plugin decides it from the
 * site: tracing headers only where the site has a server of its own to read
 * them.
 */

import type { Plugin } from "vite";
import { describe, expect, it } from "vitest";
import { CLIENT_ID } from "./client-module.ts";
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
