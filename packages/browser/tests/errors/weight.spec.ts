/**
 * A page pays for exception processing (the stack parsers, coercers, rate
 * limiter and sender) only once it loads: the errors entry, with everything it
 * imports up front, holds the handlers and none of processing, which comes in
 * a chunk the entry imports dynamically. Built as `scripts/build.mjs` builds
 * the ES modules, with esbuild.
 */

import * as esbuild from "esbuild";

const PROCESSING =
	/src\/errors\/(processing|exceptions|error-properties-builder|property-matching|chunk-ids|release)\.ts$|src\/errors\/(parsers|coercers)\/|src\/common\/bucketed-rate-limiter\.ts$/;

/** Every input an output loads up front: its own, and its static imports', transitively. */
function staticInputs(metafile: esbuild.Metafile, output: string): string[] {
	const seen = new Set<string>();
	const inputs: string[] = [];
	const visit = (file: string) => {
		if (seen.has(file)) return;
		seen.add(file);
		const info = metafile.outputs[file];
		if (!info) return;
		inputs.push(...Object.keys(info.inputs));
		for (const imported of info.imports) {
			if (imported.kind !== "dynamic-import" && !imported.external) visit(imported.path);
		}
	};
	visit(output);
	return inputs;
}

describe("exception capture's weight", () => {
	it("is the handlers' up front, and processing's only once it loads", async () => {
		const { metafile } = await esbuild.build({
			absWorkingDir: new URL("../..", import.meta.url).pathname,
			entryPoints: { index: "src/index.ts", errors: "src/errors/index.ts" },
			bundle: true,
			splitting: true,
			format: "esm",
			platform: "browser",
			target: "es2022",
			write: false,
			outdir: "out",
			chunkNames: "chunks/[name]-[hash]",
			metafile: true,
			define: { __PLOVENT_BROWSER_VERSION__: JSON.stringify("0.0.0") },
			logLevel: "silent",
		});
		for (const name of ["index", "errors"]) {
			const inputs = staticInputs(metafile, `out/${name}.js`);
			expect(inputs.length, name).toBeGreaterThan(0);
			expect(
				inputs.filter((input) => PROCESSING.test(input)),
				name,
			).toEqual([]);
		}
		expect(staticInputs(metafile, "out/errors.js")).toContain("src/errors/wrapping.ts");

		const lazy = metafile.outputs["out/errors.js"]!.imports.filter(
			(imported) => imported.kind === "dynamic-import",
		);
		expect(lazy).toHaveLength(1);
		const processing = staticInputs(metafile, lazy[0]!.path);
		for (const module of [
			"src/errors/processing.ts",
			"src/errors/error-properties-builder.ts",
			"src/errors/parsers/index.ts",
			"src/errors/coercers/error-coercer.ts",
		]) {
			expect(processing).toContain(module);
		}
	});
});
