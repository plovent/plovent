/**
 * A page pays up front only for small entries: the client's own entries pull
 * none of autocapture, heatmaps or dead clicks, and each of those entries
 * pulls none of what it does, which comes in chunks it imports dynamically
 * only once it is on: autocapture's capture part, the heatmap collector, and
 * the dead-click detector, which heatmaps import too. Built as
 * `scripts/build.mjs` builds, with esbuild.
 */

import * as esbuild from "esbuild";

/** The modules each lazy part holds, which no entry may pull up front. */
const LAZY = {
	capture: /src\/autocapture\/capture\.ts$/,
	collector: /src\/heatmaps\/collector\.ts$/,
	detector: /src\/dead-clicks\/(detector|native)\.ts$/,
	dom: /src\/dom\/(autocapture-utils|elements|element-utils|rageclick)\.ts$/,
} as const;
const ANY_LAZY = new RegExp(
	Object.values(LAZY)
		.map((part) => part.source)
		.join("|"),
);

async function build() {
	const result = await esbuild.build({
		absWorkingDir: new URL("../..", import.meta.url).pathname,
		entryPoints: {
			index: "src/index.ts",
			core: "src/core.ts",
			autocapture: "src/autocapture/index.ts",
			heatmaps: "src/heatmaps/index.ts",
			"dead-clicks": "src/dead-clicks/index.ts",
		},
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
	return result.metafile;
}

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

/** The outputs an output imports dynamically, each with what it loads up front. */
function lazyOf(metafile: esbuild.Metafile, output: string): string[][] {
	return (metafile.outputs[output]?.imports ?? [])
		.filter((imported) => imported.kind === "dynamic-import")
		.map((imported) => staticInputs(metafile, imported.path));
}

describe("autocapture's, heatmaps' and dead clicks' weight", () => {
	it("is none of the client's, and only a small entry's until each is on", async () => {
		const metafile = await build();
		const entry = (name: string) => `out/${name}.js`;

		for (const name of ["index", "core", "autocapture", "heatmaps", "dead-clicks"]) {
			const inputs = staticInputs(metafile, entry(name));
			expect(inputs.length, name).toBeGreaterThan(0);
			expect(
				inputs.filter((input) => ANY_LAZY.test(input)),
				name,
			).toEqual([]);
		}

		// Each entry imports exactly its own part, dynamically.
		const holds = (chunks: string[][], part: RegExp) =>
			chunks.filter((inputs) => inputs.some((input) => part.test(input)));
		expect(holds(lazyOf(metafile, entry("autocapture")), LAZY.capture)).toHaveLength(1);
		expect(holds(lazyOf(metafile, entry("heatmaps")), LAZY.collector)).toHaveLength(1);
		expect(holds(lazyOf(metafile, entry("dead-clicks")), LAZY.detector)).toHaveLength(1);
		for (const name of ["autocapture", "heatmaps", "dead-clicks"]) {
			expect(lazyOf(metafile, entry(name)), name).toHaveLength(1);
		}

		// Heatmaps' collector imports the dead-click detector only as it starts, as a chunk of its own.
		const collector = Object.keys(metafile.outputs).find((output) =>
			Object.keys(metafile.outputs[output]!.inputs).some((input) => LAZY.collector.test(input)),
		)!;
		expect(staticInputs(metafile, collector).filter((input) => LAZY.detector.test(input))).toEqual(
			[],
		);
		expect(holds(lazyOf(metafile, collector), LAZY.detector)).toHaveLength(1);
	});
});
