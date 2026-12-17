/*
 * The package's tests, with `@plovent/browser`'s core as its build takes it
 * in: this package's version.ts in place of the browser's (scripts/build.mjs).
 * The web client's tests share that core, so its events say this package's
 * name here, where in an app they say the browser's. `asBuilt` is the same
 * for a test elsewhere that runs the client (conformance/).
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type ViteUserConfig } from "vitest/config";

const root = dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
	version: string;
};
const browserSource = join(root, "../browser/src");

/** The client's core as the package's build takes it in. */
export const asBuilt = {
	define: { __PLOVENT_REACT_NATIVE_VERSION__: JSON.stringify(version) },
	resolve: {
		// `@plovent/browser/src/*`, which the repository alone resolves (its `@plovent/source` export),
		// and the browser's own entries, which the web client imports, from their source.
		alias: [
			{ find: /^@plovent\/browser\/src\/(.*)$/u, replacement: `${browserSource}/$1` },
			{ find: /^@plovent\/browser$/u, replacement: `${browserSource}/index.ts` },
			{ find: /^@plovent\/browser\/(flags|errors)$/u, replacement: `${browserSource}/$1/index.ts` },
		],
	},
	plugins: [
		{
			name: "plovent-react-native-version",
			enforce: "pre" as const,
			resolveId(source: string, importer: string | undefined) {
				const target =
					source.startsWith(".") && importer ? resolve(dirname(importer), source) : source;
				return target === join(browserSource, "version.ts")
					? join(root, "src/version.ts")
					: undefined;
			},
		},
	],
} satisfies ViteUserConfig;

export default defineConfig({
	...asBuilt,
	test: {
		name: "react-native",
		root,
		include: ["src/**/*.test.{ts,tsx}"],
		// Node 25 on has a global `localStorage` and `sessionStorage` that the core would find.
		execArgv: ["--no-experimental-webstorage"],
	},
});
