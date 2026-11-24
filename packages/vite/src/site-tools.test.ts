/**
 * The site's tools for agents (`siteTools`), as the plugin hands them on:
 * none unless asked for; the MCP endpoint's settings in the site's server's
 * configuration (`virtual:plovent/server`, `@plovent/worker`'s `siteTools`);
 * and the page's WebMCP registration in the browser's client
 * (`@plovent/browser/tools`), its forms posted below the first-party path.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "vite";
import { describe, expect, it } from "vitest";
import { CLIENT_ID } from "./client-module.ts";
import { plovent, type PloventOptions } from "./plugin.ts";

type Hook = (...args: unknown[]) => unknown;
const call = (plugin: Plugin, name: keyof Plugin, self: object, ...args: unknown[]): unknown => {
	const hook = plugin[name] as Hook | { handler: Hook } | undefined;
	const fn = typeof hook === "function" ? hook : hook?.handler;
	return fn?.apply(self, args);
};

const CONTACT = {
	id: "contact",
	description: "Ask the team a question.",
	fields: { email: { type: "email" as const, required: true } },
};

function built(options: PloventOptions) {
	const plugin = plovent({
		host: "https://plovent.example.com",
		projectToken: "phc_x",
		...options,
	});
	call(
		plugin,
		"config",
		{},
		{ root: mkdtempSync(join(tmpdir(), "plovent-tools-")) },
		{ command: "build", mode: "production" },
	);
	return plugin;
}

/** The browser's client module, as a production build loads it. */
const clientOf = (options: PloventOptions): string =>
	String(
		call(
			built(options),
			"load",
			{ environment: { name: "client", config: { consumer: "client" } } },
			`\0${CLIENT_ID}`,
		),
	);

/** `virtual:plovent/server`'s configuration, as a build's server environment loads it. */
async function serverOf(options: PloventOptions): Promise<Record<string, unknown>> {
	const code = await call(
		built(options),
		"load",
		{ environment: { name: "ssr", config: { consumer: "server" } } },
		"\0virtual:plovent/server",
	);
	return JSON.parse(/^export default (.*);$/mu.exec(String(code))?.[1] ?? "null") as Record<
		string,
		unknown
	>;
}

describe("the site's tools for agents", () => {
	it("are none unless the site asks for them", async () => {
		expect(clientOf({})).not.toContain("@plovent/browser/tools");
		expect((await serverOf({})).siteTools).toBeUndefined();
	});

	it("turn on the Worker's endpoint and the page's WebMCP, with the forms named", async () => {
		const options: PloventOptions = {
			siteTools: { forms: [CONTACT], name: "Example", rateLimiter: "TOOLS_RATE" },
			server: { binding: "PLOVENT", firstParty: { path: "/_plovent" } },
		};
		expect((await serverOf(options)).siteTools).toEqual({
			mcp: true,
			forms: [CONTACT],
			name: "Example",
			rateLimiter: "TOOLS_RATE",
		});
		const page = clientOf(options);
		expect(page).toContain(`import { siteTools } from "@plovent/browser/tools";`);
		expect(page).toContain(`siteTools(${JSON.stringify({ forms: [CONTACT], path: "/_plovent" })})`);
	});

	it("leave either surface off where it says so", async () => {
		expect((await serverOf({ siteTools: { mcp: false } })).siteTools).toBeUndefined();
		expect(clientOf({ siteTools: { webmcp: false } })).not.toContain("@plovent/browser/tools");
		expect(clientOf({ siteTools: true })).toContain(`siteTools({"path":"/_p"})`);
	});
});
