/*
 * For a package whose build bundles `@plovent/browser`'s source into one of
 * its modules (@plovent/react-native's core, @plovent/react-native-replay's):
 * that module's declarations, which tsc wrote naming the browser's sources
 * (`@plovent/browser/src/*`), an install of neither package has, built again
 * into one with the browser's own declarations (its dist/, built first) that
 * they reach, by Rolldown's declaration plugin, as scripts/build-package.mjs
 * builds a module's that takes in the deployment's packages.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Builds `dist/<name>.d.ts` in the package at `root` again, with the browser's declarations in it. */
export async function bundleBrowserDeclarations(root, name) {
	const browserDeclarations = path.join(root, "../browser/dist");
	const { rolldown } = await import("rolldown");
	const { dts } = await import("rolldown-plugin-dts");
	const declarations = await rolldown({
		input: { [`${name}.d`]: path.join(root, "dist", `${name}.d.ts`) },
		logLevel: "warn",
		plugins: [
			{
				name: "plovent-browser-declarations",
				resolveId: {
					order: "pre",
					handler(id, importer) {
						if (!importer) return null;
						// The browser's declaration of a module of its source, as tsc wrote it.
						if (id.startsWith("@plovent/browser/src/")) {
							return path
								.join(browserDeclarations, id.slice("@plovent/browser/src/".length))
								.replace(/\.ts$/u, ".d.ts");
						}
						// Within the browser's declarations: the one beside it, `.ts` or `.js` as tsc kept it.
						if (id.startsWith(".") && importer.startsWith(browserDeclarations)) {
							const file = path.resolve(path.dirname(importer), id).replace(/\.[jt]s$/u, ".d.ts");
							if (existsSync(file)) return file;
							throw new Error(`no declaration for ${id}, which ${importer} imports`);
						}
						return { id, external: true };
					},
				},
			},
			dts({
				dtsOnly: true,
				tsconfig: false,
				generator: { emit: (_code, file) => ({ error: `${file} has no declaration` }) },
			}),
		],
	});
	const { output } = await declarations.write({
		dir: path.join(root, "dist"),
		format: "es",
		entryFileNames: "[name].ts",
	});
	await declarations.close();
	// Rolldown marks each module's part by its path, which names the repository's folders.
	for (const chunk of output) {
		const file = path.join(root, "dist", chunk.fileName);
		writeFileSync(
			file,
			readFileSync(file, "utf8").replaceAll(/^\/\/#(?:end)?region.*(?:\n|$)/gmu, ""),
		);
	}
}
