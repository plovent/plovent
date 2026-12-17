/**
 * The published packages' import check, on files written here: every way a
 * module or a declaration file names another read, and each import of a
 * package the manifest does not declare, or of a file it does not ship,
 * refused. The built packages themselves are checked in
 * examples/builds.test.ts, and by `scripts/verify.sh`.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { importProblems, shippedFiles, specifiersOf } from "./check-packages.ts";

describe("specifiersOf", () => {
	it("reads every way a declaration file names another, and none in its comments", () => {
		const text = `/// <reference types="vite/client" />
/// <reference path="./globals.d.ts" />
/// <reference lib="dom" />
/** As \`import { x } from "@plovent/flags"\` would, which this does not. */
import type { A } from "a";
import { b } from "./b.ts";
export * from "c";
export { d } from "d/sub";
export type E = import("e").E;
import f = require("f");
declare module "virtual:plovent/server" {
	import type { G } from "g";
	const config: G;
	export default config;
}
export declare function h(value: A): void;
`;
		expect(specifiersOf("index.d.ts", text).sort()).toEqual(
			["./b.ts", "./globals.d.ts", "a", "c", "d/sub", "e", "f", "g", "vite/client"].sort(),
		);
	});

	it("reads a module's static, dynamic and required imports", () => {
		const text = `import a from "a";
export { b } from "./b.js";
const c = await import("c");
const d = require("d");
const notOne = import(name);
// import "commented";
`;
		expect(specifiersOf("index.js", text).sort()).toEqual(["./b.js", "a", "c", "d"]);
	});
});

/** A package's files, written to a folder of their own. */
function packageWith(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "plovent-check-packages-"));
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	}
	return dir;
}

const manifest = {
	name: "@plovent/worker",
	files: ["dist", "client.d.ts", "README.md"],
	dependencies: { "@plovent/browser": "0.1.0", re2js: "2.9.1" },
	peerDependencies: { vite: "^8.0.0" },
};

describe("importProblems", () => {
	it("takes the package's own files, its dependencies and peers, and the runtimes' modules", () => {
		const dir = packageWith({
			"dist/index.js": `import { a } from "./local.js";
import { flags } from "@plovent/browser/flags";
import { env } from "cloudflare:workers";
import config from "virtual:plovent/server";
import { readFile } from "node:fs/promises";
import path from "path";
import { RE2JS } from "re2js";
export { a, flags, env, config, readFile, path, RE2JS };
`,
			"dist/index.d.ts": `import type { LocalFeed } from "./local.ts";
import type { Plugin } from "vite";
export declare function plugin(feed: LocalFeed): Plugin;
export * from "@plovent/worker/slots";
`,
			"dist/local.js": "export const a = 1;\n",
			"dist/local.d.ts": "export interface LocalFeed { version: 1 }\n",
			"client.d.ts": `declare module "virtual:plovent/server" {
	const config: import("./dist/index.ts").Options;
	export default config;
}
`,
		});
		try {
			expect(importProblems(dir, manifest)).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("takes a .tsx module's declaration, and the optional peers its tarball declares", () => {
		const dir = packageWith({
			"dist/index.js": `import { Platform } from "react-native";
export { Platform };
`,
			"dist/index.d.ts": 'export { Provider } from "./react.tsx";\n',
			"dist/react.d.ts": "export declare function Provider(): null;\n",
		});
		try {
			const named = { ...manifest, ploventOptionalPeers: { "react-native": "*" } };
			expect(importProblems(dir, named)).toEqual([]);
			expect(importProblems(dir, manifest)).toEqual([
				"dist/index.js imports react-native, which is not among @plovent/worker's dependencies or peers",
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses the deployment's own packages, an undeclared one, and a file it does not ship", () => {
		const dir = packageWith({
			"dist/index.js": `import { CLICK_ID_KINDS } from "@plovent/flags/portable";
import { parse } from "tldts";
export { CLICK_ID_KINDS, parse };
`,
			"dist/index.d.ts": `import { type LocalFeed } from "@plovent/flags/portable";
export declare function f(feed: LocalFeed): import("@plovent/schema").Row;
export * from "./gone.ts";
`,
			// Outside `files`: there in the repository, not in the tarball.
			"src/index.ts": "export {};\n",
			"dist/source.d.ts": 'export * from "../src/index.ts";\n',
		});
		try {
			expect(shippedFiles(dir, manifest)).not.toContain("src/index.ts");
			expect(importProblems(dir, manifest)).toEqual([
				"dist/index.d.ts imports ./gone.ts, which the package does not ship",
				"dist/index.d.ts imports @plovent/flags/portable, which is not among @plovent/worker's dependencies or peers",
				"dist/index.d.ts imports @plovent/schema, which is not among @plovent/worker's dependencies or peers",
				"dist/index.js imports @plovent/flags/portable, which is not among @plovent/worker's dependencies or peers",
				"dist/index.js imports tldts, which is not among @plovent/worker's dependencies or peers",
				"dist/source.d.ts imports ../src/index.ts, which the package does not ship",
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
