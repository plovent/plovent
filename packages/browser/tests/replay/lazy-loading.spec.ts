/**
 * A page pays for the recorder only when it records, and for each of the
 * recorder's optional parts only when its recording uses it: the client's
 * entries and the replay entry, with everything they import up front, hold
 * none of rrweb, fflate, the recorder or its parts, which come in chunks the
 * replay entry imports dynamically, the recorder's own chunk holding none of
 * the parts, fflate's synchronous gzip among them. Built as
 * `scripts/build.mjs` builds, with esbuild.
 */

import * as esbuild from "esbuild";

const RECORDER = /node_modules\/.*(@rrweb|fflate)|src\/replay\/recorder\.ts$/;
/** Each optional part's own modules (src/replay/parts.ts). */
const PARTS = {
	console: /@rrweb\/rrweb-plugin-console-record|src\/replay\/console-capture\.ts$/,
	network: /src\/replay\/(network-plugin|network-config|network-capture|denylist)\.ts$/,
	jsonLd: /src\/replay\/json-ld\.ts$/,
	triggerGroups: /src\/replay\/trigger-groups\.ts$/,
	gzip: /node_modules\/.*fflate|src\/replay\/fflate-gzip\.ts$/,
} as const;
const ANY_PART = new RegExp(
	Object.values(PARTS)
		.map((part) => part.source)
		.join("|"),
);

async function build() {
	const result = await esbuild.build({
		absWorkingDir: new URL("../..", import.meta.url).pathname,
		entryPoints: {
			index: "src/index.ts",
			core: "src/core.ts",
			replay: "src/replay/index.ts",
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

describe("session replay's weight", () => {
	it("is none of the client's, and only the replay entry's until a session is recorded", async () => {
		const metafile = await build();
		const outputs = Object.keys(metafile.outputs);
		const entry = (name: string) => outputs.find((file) => file === `out/${name}.js`)!;

		for (const name of ["index", "core", "replay"]) {
			const inputs = staticInputs(metafile, entry(name));
			expect(inputs.length, name).toBeGreaterThan(0);
			expect(inputs.filter((input) => RECORDER.test(input) || ANY_PART.test(input))).toEqual([]);
		}

		// The recorder and each part: dynamic imports of the replay entry, each a chunk of its own.
		const replay = metafile.outputs[entry("replay")]!;
		const lazy = replay.imports
			.filter((imported) => imported.kind === "dynamic-import")
			.map((imported) => staticInputs(metafile, imported.path));
		expect(lazy).toHaveLength(1 + Object.keys(PARTS).length);
		const recorderInputs = lazy.find((inputs) =>
			inputs.some((input) => input.includes("@rrweb/record")),
		)!;
		// The recorder's own chunk holds none of the parts, fflate among them.
		expect(recorderInputs.filter((input) => ANY_PART.test(input))).toEqual([]);
		for (const [name, part] of Object.entries(PARTS)) {
			const chunks = lazy.filter((inputs) => inputs.some((input) => part.test(input)));
			expect(chunks, name).toHaveLength(1);
			// and none of rrweb's recorder, which only the recorder's chunk holds
			expect(
				chunks[0]!.filter((input) => input.includes("@rrweb/record/")),
				name,
			).toEqual([]);
		}
	});
});
