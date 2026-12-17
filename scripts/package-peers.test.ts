/**
 * A package's optional peers, written into its manifest while it is packed
 * and taken out after (scripts/package-peers.mjs), run as its `prepack` and
 * `postpack` run it: in the package's directory.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("package-peers.mjs", import.meta.url));
const run = (dir: string, action: string) =>
	execFileSync(process.execPath, [SCRIPT, action], { cwd: dir, stdio: "pipe" });

const MANIFEST = `{
	"name": "@plovent/react-native",
	"peerDependencies": {
		"react": ">=18.0.0"
	},
	"ploventOptionalPeers": {
		"expo-device": "*",
		"react-native": "*"
	}
}
`;

describe("package-peers", () => {
	it("declares them while the package is packed, and puts the manifest back as it was", () => {
		const dir = mkdtempSync(join(tmpdir(), "plovent-peers-"));
		try {
			writeFileSync(join(dir, "package.json"), MANIFEST);
			run(dir, "add");
			const packed = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
			expect(packed.peerDependencies).toEqual({
				react: ">=18.0.0",
				"expo-device": "*",
				"react-native": "*",
			});
			expect(packed.peerDependenciesMeta).toEqual({
				"expo-device": { optional: true },
				"react-native": { optional: true },
			});
			expect(packed).not.toHaveProperty("ploventOptionalPeers");
			// A second pack before the first was put back would keep the packed manifest as the original.
			expect(() => run(dir, "add")).toThrow(/a pack that stopped/u);
			run(dir, "remove");
			expect(readFileSync(join(dir, "package.json"), "utf8")).toBe(MANIFEST);
			expect(existsSync(join(dir, "node_modules", ".plovent-package.json"))).toBe(false);
			// Nothing kept, nothing to put back.
			run(dir, "remove");
			expect(readFileSync(join(dir, "package.json"), "utf8")).toBe(MANIFEST);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
