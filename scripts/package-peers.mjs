/*
 * A package's optional peers in its manifest while it is packed: `add` in its
 * `prepack`, `remove` in its `postpack`, run in the package's directory, as
 * `package-notices.mjs` does with LICENSE and NOTICE.
 *
 * `ploventOptionalPeers` in package.json names modules the package loads
 * where the app has them, each with its range: `@plovent/react-native`
 * requires Expo's modules and React Native this way. A published package
 * declares them as optional peers, so a strict install (pnpm's, Yarn's Plug'n'Play)
 * lets it reach the app's copy. This repository's manifest does not: pnpm
 * resolves even an optional peer into the lockfile, and would take all of
 * Expo and React Native into the workspace for one package's sake.
 *
 * `add` keeps the manifest as it was in `node_modules/.plovent-package.json`,
 * which git and the tarball both leave out, and writes the peers into
 * `peerDependencies` and `peerDependenciesMeta`, without the field that
 * named them; pnpm reads the manifest again after `prepack`, so the tarball
 * has them. `remove` puts the kept manifest back, byte for byte. A pack that
 * stops between the two leaves package.json changed, for git to show.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The manifest as packed: the optional peers declared, the field that named them gone. */
export function withOptionalPeers(manifest) {
	const peers = manifest.ploventOptionalPeers ?? {};
	const { ploventOptionalPeers: _named, ...rest } = manifest;
	return {
		...rest,
		peerDependencies: { ...rest.peerDependencies, ...peers },
		peerDependenciesMeta: {
			...rest.peerDependenciesMeta,
			...Object.fromEntries(Object.keys(peers).map((name) => [name, { optional: true }])),
		},
	};
}

/** `add` or `remove`, in the package's directory `dir`. */
export function packagePeers(action, dir) {
	const manifestPath = path.join(dir, "package.json");
	const kept = path.join(dir, "node_modules", ".plovent-package.json");
	if (action === "add") {
		if (existsSync(kept)) {
			throw new Error(
				`package-peers: ${kept} is there already, from a pack that stopped: put it back over package.json, or delete it`,
			);
		}
		const text = readFileSync(manifestPath, "utf8");
		mkdirSync(path.dirname(kept), { recursive: true });
		writeFileSync(kept, text);
		writeFileSync(
			manifestPath,
			`${JSON.stringify(withOptionalPeers(JSON.parse(text)), null, 2)}\n`,
		);
	} else if (action === "remove") {
		if (existsSync(kept)) renameSync(kept, manifestPath);
	} else {
		throw new Error(`package-peers: say "add" or "remove", not ${JSON.stringify(action)}`);
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url))
	packagePeers(process.argv[2], process.cwd());
