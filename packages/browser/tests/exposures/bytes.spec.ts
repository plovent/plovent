/*
 * What exposure forwarding costs a page: nothing in the default client or
 * the flags, which never import it; its entry and each recipe, minified and
 * gzipped as a site's bundler ships them, within a budget each.
 */

import { gzipSync } from "node:zlib";
import * as esbuild from "esbuild";

const ROOT = new URL("../..", import.meta.url).pathname;

const built = async (entry: string) => {
	const result = await esbuild.build({
		absWorkingDir: ROOT,
		entryPoints: [entry],
		bundle: true,
		format: "esm",
		minify: true,
		write: false,
		metafile: true,
		platform: "browser",
		target: "es2022",
		define: { __PLOVENT_BROWSER_VERSION__: JSON.stringify("0.0.0") },
		logLevel: "silent",
	});
	const code = result.outputFiles[0]!.contents;
	return { inputs: Object.keys(result.metafile.inputs), gzipped: gzipSync(code).length };
};

/** Gzipped bytes each may take: as measured (1,062; 255, 303, 324, 346, 307, 321, 253), about a fifth to spare. */
const BUDGETS: Record<string, number> = {
	"src/exposures/index.ts": 1_300,
	"src/exposures/gtm.ts": 310,
	"src/exposures/ga4.ts": 370,
	"src/exposures/segment.ts": 390,
	"src/exposures/statsig.ts": 420,
	"src/exposures/amplitude.ts": 370,
	"src/exposures/heap.ts": 390,
	"src/exposures/adobe.ts": 310,
};

describe("exposure forwarding's bytes", () => {
	it("are none of the default client's, nor the flags'", async () => {
		for (const entry of ["src/index.ts", "src/flags/index.ts", "src/on-demand.ts"]) {
			const { inputs } = await built(entry);
			expect(
				inputs.filter((input) => input.startsWith("src/exposures/")),
				entry,
			).toEqual([]);
		}
	});

	for (const [entry, budget] of Object.entries(BUDGETS)) {
		it(`${entry} stays within ${budget} bytes gzipped`, async () => {
			const { gzipped } = await built(entry);
			expect(gzipped).toBeLessThanOrEqual(budget);
		});
	}
});
