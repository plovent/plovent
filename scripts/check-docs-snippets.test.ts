/**
 * The install snippets' checks, each catching the drift it is for, planted in
 * text. That the repository's docs pass them is `check-docs.test.ts`'s.
 */

import { describe, expect, it } from "vitest";
import {
	exampleProblems,
	importProblem,
	importsOf,
	keyPaths,
	optionPathsIn,
	optionProblem,
	optionSchema,
	snippetFile,
	virtualModules,
	workspace,
} from "./check-docs-snippets.ts";

describe("imports", () => {
	it("reads default, named, type, renamed and side-effect imports", () => {
		expect(
			importsOf(`import plovent from "@plovent/astro";
import { type FeatureFlagResult, FeatureFlagsExtension as Flags } from "@plovent/browser/flags";
import {
	createMiddleware,
	createStart,
} from "@tanstack/react-start";
import "virtual:plovent/client";`),
		).toEqual([
			{ spec: "@plovent/astro", names: ["default"] },
			{ spec: "@plovent/browser/flags", names: ["FeatureFlagResult", "FeatureFlagsExtension"] },
			{ spec: "@tanstack/react-start", names: ["createMiddleware", "createStart"] },
			{ spec: "virtual:plovent/client", names: [] },
		]);
	});

	it("passes what the packages export, and refuses a name, a subpath or a virtual module they do not", () => {
		const world = workspace();
		const problem = (code: string) => importsOf(code).map((found) => importProblem(found, world));
		expect(
			problem(`import { ploventRequest } from "@plovent/vite/tanstack-start";
import { plovent, release } from "virtual:plovent/client";
import { ErrorsExtension } from "@plovent/browser/errors";
import PrivacyNotice from "@plovent/astro/components/PrivacyNotice.astro";
import { createPlovent, useFeatureFlag } from "@plovent/react-native";`),
		).toEqual([null, null, null, null, null]);
		expect(
			problem(`import { ploventMiddleware } from "@plovent/vite/tanstack-start";
import { plovent } from "@plovent/vite/astro";
import { flags } from "virtual:plovent/flags";
import { release } from "@plovent/nowhere";
import { createPostHog } from "@plovent/react-native";`),
		).toEqual([
			"`@plovent/vite/tanstack-start` exports no `ploventMiddleware`",
			"`@plovent/vite/astro`: `./astro` is not in @plovent/vite's exports",
			"`virtual:plovent/flags` is no module the plugin serves (packages/vite/client.d.ts)",
			"`@plovent/nowhere` is no package of the repository",
			// Its source by condition: the default one, the device's.
			"`@plovent/react-native` exports no `createPostHog`",
		]);
	});

	it("reads what each virtual module declares", () => {
		const modules = virtualModules(`declare module "virtual:plovent/server" {
	const config: WorkerOptions | null;
	export default config;
}

declare module "virtual:plovent/client" {
	export const plovent: Promise<PostHog> | undefined;
	export { release } from "virtual:plovent/release";
}
`);
		expect(modules.get("virtual:plovent/server")).toEqual(new Set(["default"]));
		expect(modules.get("virtual:plovent/client")).toEqual(new Set(["plovent", "release"]));
	});
});

describe("options", () => {
	const schema = optionSchema();

	it("reads a call's keys, nested and shorthand", () => {
		expect(
			keyPaths(
				`{ capture: { consent: { banner: { privacyUrl: "/privacy" } } }, server: { bootstrap: { timeoutMs, flagKeys } } }`,
			),
		).toEqual([
			["capture"],
			["capture", "consent"],
			["capture", "consent", "banner"],
			["capture", "consent", "banner", "privacyUrl"],
			["server"],
			["server", "bootstrap"],
			["server", "bootstrap", "timeoutMs"],
			["server", "bootstrap", "flagKeys"],
		]);
		expect(
			optionPathsIn(
				'Set `sourcemaps.failOnError`, or `plovent({ server: { binding: "PLOVENT" } })`.',
			),
		).toEqual([["server"], ["server", "binding"], ["sourcemaps", "failOnError"]]);
	});

	it("passes the plugin's options, and refuses one it does not have", () => {
		for (const path of [
			"capture.consent.banner.privacyUrl",
			"server.bootstrap.timeoutMs",
			"sourcemaps.deleteAfterUpload",
			"release.version",
		]) {
			expect(optionProblem(path.split("."), schema), path).toBeNull();
		}
		expect(optionProblem(["capture", "consent", "banner", "privacyURL"], schema)).toBe(
			"`capture.consent.banner.privacyURL`: BannerOptions has no `privacyURL`",
		);
		expect(optionProblem(["server", "bindings"], schema)).toBe(
			"`server.bindings`: ServerOptions has no `bindings`",
		);
	});
});

describe("the examples", () => {
	it("names a snippet's file by its title, or its first line", () => {
		expect(snippetFile({ line: 1, info: ["ts", 'title="src/start.ts"'], text: "" })).toBe(
			"src/start.ts",
		);
		expect(snippetFile({ line: 1, info: ["ts"], text: "// vite.config.ts, TanStack Start" })).toBe(
			"vite.config.ts",
		);
		expect(snippetFile({ line: 1, info: ["ts"], text: "// the Worker's entry" })).toBeNull();
	});

	it("refuses a snippet that imports what its example does not", () => {
		const example = importsOf(`import { plovent } from "@plovent/vite";
import { defineConfig } from "vite";`);
		expect(exampleProblems(importsOf(`import { plovent } from "@plovent/vite";`), example)).toEqual(
			[],
		);
		expect(
			exampleProblems(
				importsOf(`import plovent from "@plovent/vite";
import { cloudflare } from "@cloudflare/vite-plugin";`),
				example,
			),
		).toEqual([
			"imports `default` from `@plovent/vite`; the example does not",
			"imports `@cloudflare/vite-plugin`, which the example does not",
		]);
	});
});
