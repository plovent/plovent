/**
 * What the plugin says, and what it leaves unsaid, about source maps it turned
 * on: a stylesheet's map being off concerns no one, as plovent never uploads
 * one; a script's is said once, in plovent's words; and a build's note that
 * nothing was uploaded is said once a process, however many builds run in it.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin, ResolvedConfig } from "vite";

/** A log as Rolldown hands it to `onLog`. */
type RollupLog = { code?: string; plugin?: string; message: string; id?: string };
import { describe, expect, it, vi } from "vitest";
import { plovent } from "./plugin.ts";

type Hook = (...args: unknown[]) => unknown;
const call = (plugin: Plugin, name: keyof Plugin, ...args: unknown[]): unknown => {
	const hook = plugin[name] as Hook | { handler: Hook } | undefined;
	const fn = typeof hook === "function" ? hook : hook?.handler;
	return fn?.apply({}, args);
};

/** A plugin as a production build of the client sees it, its maps turned on by plovent. */
function building(options: Parameters<typeof plovent>[0] = {}) {
	const said: string[] = [];
	const logger = {
		info: (message: string) => said.push(`info ${message}`),
		warn: (message: string) => said.push(`warn ${message}`),
	};
	const plugin = plovent({
		host: "https://plovent.example.com",
		projectToken: "phc_x",
		sourcemaps: { apiToken: "phx_token" },
		...options,
	});
	call(plugin, "config", { root: process.cwd() }, { command: "build", mode: "production" });
	call(plugin, "configResolved", { root: process.cwd(), logger } as unknown as ResolvedConfig);
	call(plugin, "configEnvironment", "client", { consumer: "client", build: {} });
	return { plugin, said };
}

const broken = (id: string | undefined, plugin: string): RollupLog => ({
	code: "SOURCEMAP_BROKEN",
	plugin,
	message: `Sourcemap is likely to be incorrect: a plugin (${plugin}) was used to transform files, but didn't generate a sourcemap for the transformation.`,
	...(id ? { id } : {}),
});

describe("the plugin's logs", () => {
	it("drops what a stylesheet's broken map says, which plovent never uploads", () => {
		const { plugin, said } = building();
		expect(
			call(
				plugin,
				"onLog",
				"warn",
				broken("/site/src/styles/app.css?url", "@tailwindcss/vite:generate:build"),
			),
		).toBe(false);
		expect(call(plugin, "onLog", "warn", broken("/site/src/styles/app.css", "vite:css-post"))).toBe(
			false,
		);
		expect(call(plugin, "onLog", "warn", broken(undefined, "vite:css-post"))).toBe(false);
		expect(said).toEqual([]);
	});

	it("says a script's in plovent's words, once, as the map plovent uploads for it will be off", () => {
		const { plugin, said } = building();
		const log = broken("/site/src/main.ts", "some-plugin");
		expect(call(plugin, "onLog", "warn", log)).toBe(false);
		expect(call(plugin, "onLog", "warn", log)).toBe(false);
		expect(said).toEqual([
			"warn plovent: some-plugin changes /site/src/main.ts without a source map, so exceptions in it will be shown against the wrong lines of source. Its documentation may say how to turn its source maps on.",
		]);
		// Anything else passes as it is.
		expect(
			call(plugin, "onLog", "warn", { code: "CIRCULAR_DEPENDENCY", message: "x" }),
		).toBeUndefined();
	});

	it("leaves the logs alone where the app turned its own maps on", () => {
		const said: string[] = [];
		const plugin = plovent({
			host: "https://plovent.example.com",
			projectToken: "phc_x",
			sourcemaps: { apiToken: "t" },
		});
		call(plugin, "config", { root: process.cwd() }, { command: "build", mode: "production" });
		call(plugin, "configResolved", {
			root: process.cwd(),
			logger: { info: () => {}, warn: (m: string) => said.push(m) },
		});
		call(plugin, "configEnvironment", "client", { consumer: "client", build: { sourcemap: true } });
		expect(
			call(plugin, "onLog", "warn", broken("/site/src/app.css", "vite:css-post")),
		).toBeUndefined();
	});

	it("notes once a process that nothing is uploaded without a token, however many builds", () => {
		const root = mkdtempSync(join(tmpdir(), "plovent-note-"));
		vi.stubEnv("PLOVENT_API_TOKEN", undefined);
		try {
			const notes: string[] = [];
			for (let build = 0; build < 5; build++) {
				const plugin = plovent({ host: "https://plovent.example.com", projectToken: "phc_x" });
				call(plugin, "config", { root }, { command: "build", mode: "production" });
				call(plugin, "configResolved", {
					root,
					logger: { info: (m: string) => notes.push(m), warn: (m: string) => notes.push(m) },
				} as unknown as ResolvedConfig);
			}
			expect(notes).toEqual([
				"plovent: source maps not uploaded: set PLOVENT_API_TOKEN (a token with error_tracking:write) to upload them.",
			]);
		} finally {
			vi.unstubAllEnvs();
			rmSync(root, { recursive: true, force: true });
		}
	});
});
